// What a request is really doing now (w418, asked by Lothsahn): Working, Waiting on input, Queued, Blocked, Merged with a
// follow-up pending, or Stalled, derived live from its workers and its own fields. Shown by list_work, read_work and the
// Dispatcher page; it never changes a request. The stored status (and the cleanup's `stalled`, which still decides what
// it closes or stalls, server/ledgerSweep.ts) stays as it is (docs/orchestrators.md, "Ledger").
//
// The three waits (w643, Lothsahn: "make sure you consistently apply all 3 states in all cases"): Waiting on input is a
// PERSON who must act, and says on whom; Queued is capacity ONLY (no free machine, sandbox or agent slot), and a Queued
// request while a computer that could take it has room is flagged (w9482: one not decided yet, its [work request] in the
// dispatcher's pile, is Queued too, for the dispatcher, unflagged); Blocked is a THING (another request, a deploy, a
// machine, a usage limit, a lock, a time, CI) and names it. A worker between turns with its own work still going (a
// background job such as CI, a check-in it set) is Working: it holds the request and comes back to it by itself.
//
// w2428 (lothsahn: "If it's not on a machine and it's not actively doing work it shouldn't be working"; w2014 showed
// "Working (71ecf40d stopped until its check-in tomorrow 16:04 UTC)"): a request whose only pending thing is its own
// stopped worker's check-in, still ahead, is Sleeping, "until tomorrow 16:04 UTC". Only when no worker of it is mid-turn or
// alive between turns (a live process holds an agent slot and may run a job or a bench ticket), and its sleeper holds no
// sandbox (released, or none) and has no message queued (one queued resumes it now: a released worker spoken for by a
// sandbox is one of those, placeAgain.claims). Every earlier line (a person, a gate, a queue, a bench lock, a build hold)
// still wins. A check-in that has come due is not Sleeping: it is Working for its 2-minute grace (OVERDUE_MS, the check-in
// fires), then Stalled when nothing resumed it, as before.
//
// w691 (w665: a worker that needed a person to reboot a Mac set check-ins and showed Working for 10 hours): a worker that
// says only a person can move it on is Waiting on input, check-in or not. Its own declaration (the waiting_on_person
// tool, SessionInfo.waitingOn) comes first; the "still open:" line of its report is read as a backstop (personWaitIn).
// And a worker whose agent host never started (SessionInfo.hostFailure) is Blocked on its machine, not mid-turn.
//
// w1504 (w1243 showed Waiting on input on Ben, and its slot "Needs you", for days after Ben had answered and the PR the
// report named had merged; Ben: "i dont know what it needs me to do for this slot"): a person-wait counts only until that
// person answers the request (a note, or a [needs you] answer) or a pull request it names merges, whichever comes first
// (personWaitSettled), and a request Blocked on a thing shows Blocked unless the person-wait is newer than its gates.
//
// w1812 (worker c28c5061 asked one set of questions, raised on both w1767 and w1768; Ben answered on w1767 and was asked
// again on w1768: "i already answered this why are you asking me in the waiting on input for this still"): one question from
// one worker on several requests is one wait. The person's answer on any of them, given after it was raised, settles it on
// all of them (sharedWaitSettled).
//
// w1841 (Ben's Stalled filter showed six requests that were not stalled: "why are these stalled?"): Stalled is only what
// nothing will move. A worker an urgent release's build paused is Blocked on that build, and one whose report waits on a
// machine's bench lock is Blocked on that lock (both resume by themselves). A wait on the bug's reporter or a player
// (through FFBox and Discord) is Waiting, on them, and never goes to a person's orchestrator as [needs you]. A wait on a
// person counts whichever worker of the request said it, also one that went on to other work since (its last report on
// the request, read from the log). A worker that waits on another request's worker (its files, its results) is Blocked on
// that request. And a worker that says it waits on the orchestrator for its own work says so in the Stalled line.
import { effectivePriority } from './effectivePriority.ts';
import { needsAwayText } from './availability.ts';
import { asWorkPriority, questionFor, type BenchLock, type BuildHold, type Requester, type SessionInfo, type WorkItem } from './types.ts';
import { agentState, comesBackByItself, holdsSandbox, hostFailureText, utcTime } from './agentState.ts';
import { isFetchingDetail } from './attachments.ts';
import { clearedByHand, gatesName, gatesOf, onRequest, resumeComing, waitElsewhere } from './blockers.ts';
import { admitsPriority, ffuMissingText, ffuSlotsPass, holdLetsThrough, isFfuCargoWork, needsOf, pairRoom, pairText, reservedText, ROOM_STAND_MS, unfitWhy, type ReservedRoom, type RoomFit } from './capacity.ts';
import type { QueueWait } from './queueWaits.ts';
import { lostLine, lostStands } from './lostCheckIn.ts';
import { CARD_PENDING_MS, cardHeld } from './cardReview.ts';
import { heldForGame } from './gameHold.ts';

export type WorkLiveState = 'working' | 'sleeping' | 'waiting' | 'queued' | 'blocked' | 'paused' | 'followup' | 'stalled';
export const WORK_LIVE_STATES: readonly WorkLiveState[] = ['working', 'sleeping', 'waiting', 'queued', 'blocked', 'paused', 'followup', 'stalled'];
export const WORK_LIVE_LABEL: Record<WorkLiveState, string> = {
  working: 'Working',
  sleeping: 'Sleeping',
  waiting: 'Waiting on input',
  queued: 'Queued',
  blocked: 'Blocked',
  paused: 'Paused',
  followup: 'Merged, follow-up pending',
  stalled: 'Stalled',
};

export interface WorkLive {
  state: WorkLiveState;
  /** Why, in a few words: who works on it, what it waits for, why nothing is. */
  why: string;
  /** Waiting on input: who it waits on (display names, or "a reviewer"). Blocked: what it waits on ("w633 finishing"). */
  waitsOn?: string[];
  /**
   * Queued while a computer that could take it has room (w643): a bug the dispatcher must fix (start it, or block it on
   * what it really waits for). Names the computers.
   */
  roomOn?: string[];
  /** Waiting on input for something a worker asked (its permission, declaration or report; w1504): that worker's session id. */
  worker?: string;
  /** Working (w1104): the machines its working workers run on, each once, in the workers' order ("lothdesktop", "beast"); absent when none is known. */
  machines?: string[];
  /**
   * Waiting on input on someone outside the team (w1841): the bug's reporter or a player, through FFBox and Discord. Nobody's
   * orchestrator is sent it as [needs you]; FFBox passes their answer on.
   */
  outside?: boolean;
  /** Waiting on input on a worker's own words (w1868): its whole line, where `why` quotes it cut short. */
  line?: string;
  /**
   * Waiting on input on its requester's orchestrator (w2870): a step only an orchestrator can take (a tool workers lack). Sent
   * to that orchestrator once as `[orchestrator step]` (Orchestrators.orchestratorStep), never as a person's [needs you].
   */
  orchestrator?: boolean;
  /**
   * w4352: what it waits on is follow-up requests its worker handed up, for its requester's orchestrator to file or drop:
   * that orchestrator's backlog. w6581: Working, since the orchestrator has it, so it is not on any person's Waiting on
   * input tab. FF Factory re-sends them at 2 h, and at 12 h they become a card for that person (handUpCard, w5577;
   * Orchestrators.handUpStep).
   */
  backlog?: boolean;
  /** w5577: the hand-up's card: its person files or drops the follow-ups with one click (WorkHandedUp.card). */
  handUpCard?: boolean;
  /** w11569: Working: its question is being checked by the project's orchestrator before a person sees it. */
  inReview?: boolean;
}

/**
 * The machine ids the given workers run on (w1104), each once: a machine sandbox worker's `machineId` is the machine part of
 * "<machine>/<slot>". A worker on no machine (the portal's own host) names none.
 */
export function machinesOf(workers: readonly Pick<SessionInfo, 'machineId'>[]): string[] {
  return [...new Set(workers.map((s) => s.machineId?.split('/')[0].trim()).filter((m): m is string => !!m))];
}
const withMachines = (l: WorkLive, workers: readonly Pick<SessionInfo, 'machineId'>[]): WorkLive => {
  const machines = machinesOf(workers);
  return machines.length ? { ...l, machines } : l;
};

/** The facts that say which computers have room (WorkLiveFacts.readRoom). */
const ROOM_FACTS = ['room', 'agentRoom', 'heldRoom', 'reservedRoom', 'roomFit', 'roomSince', 'roomSlots'] as const;

/** w11141: `facts` with its room facts and shares read from readRoom when first asked for, once for the whole pass. */
function roomWhenAsked(facts: WorkLiveFacts, readRoom: NonNullable<WorkLiveFacts['readRoom']>, items: readonly WorkItem[]): void {
  let read: ReturnType<typeof readRoom> | undefined;
  for (const k of ROOM_FACTS) Object.defineProperty(facts, k, { get: () => (read ??= readRoom())[k] });
  let shares: { of: WorkLiveFacts['shares'] } | undefined;
  Object.defineProperty(facts, 'shares', { get: () => (shares ??= { of: roomShares(items, facts) }).of });
}

export interface WorkLiveFacts {
  session: (id: string) => SessionInfo | undefined;
  /**
   * w9032: the portal's people (user id and display name), so every waitsOn name is written one way: a report's "ben", a
   * requester recorded as "ben" by a standing agent, and "Ben" are one person (lothsahn: "4 are waiting on Ben, and the ledger
   * list shows 5"). Absent: names are only made to agree among themselves (canonicalPerson).
   */
  people?: readonly { userId: string; displayName: string }[];
  /**
   * w5921: "the dispatcher is rate-limited on vault-ben-2 …abcd until 2026-11-26 08:00Z" while its turns end at once on Claude's
   * usage limit (server/tokenSwitch.ts dispatcherLimited); an undecided request names it as the reason. Absent: it is not.
   */
  dispatcherLimited?: string;
  /** Every request (open ones are enough): which request a worker linked to several serves is decided across them. */
  items: readonly WorkItem[];
  /** w11141: `items` looked up by worker and by id (workLiveAll makes it): the same answers without a scan per request. */
  ledger?: LedgerLookup;
  /** w11534: why a request not in `items` may still exist: the other ledger could not be read (server/peerLedger.ts). */
  unread?: (id: string) => string | undefined;
  /**
   * The server's send queue (w384): why a message to this worker waits, if one does, and on what (w643). Default: the
   * session's own copy (SessionInfo.queuedSend, queuedOn), which the page has too.
   */
  queuedSend?: (sessionId: string) => string | undefined;
  /**
   * w11141: `room` to `roomSlots` below, worked out (once) only when a request's line first reads one of them. On the portal
   * they take every computer's placement, and only a request that waits for a computer reads them.
   */
  readRoom?: () => Pick<WorkLiveFacts, (typeof ROOM_FACTS)[number]>;
  /** The computers with room for one more game worker now (server/placement.ts roomNow); undefined when unknown. */
  room?: readonly string[];
  /** The computers with an agent slot for work that needs no editor and no game sandbox (w1098); undefined when unknown. */
  agentRoom?: readonly string[];
  /** Computers that take no work now (shared/availability.ts): offline past the blip grace, or paused. */
  away?: Readonly<Record<string, 'offline' | 'paused'>>;
  /** w11625: why a computer takes no message this moment ("m3 is being updated", "m3 is offline"), or undefined; unlike `away`, at once. */
  notNow?: (machineId: string) => string | undefined;
  /**
   * Computers with room that a placement hold keeps work off (w1089), with who and why: a Queued request says so. `except`
   * (w6876): the requests the hold lets through, for which that computer is room.
   */
  heldRoom?: readonly { id: string; why: string; for: readonly ('game' | 'agent')[]; except?: readonly string[] }[];
  /** Computers with room that placement.minPriority reserves for higher work (w1643): room only for a request at that level now. */
  reservedRoom?: readonly ReservedRoom[];
  /** Each computer with room, id to its platform and no-timed-runs reason (w1944, RoomNow.fit): work it cannot run is not WRONG beside it. */
  roomFit?: Readonly<Record<string, RoomFit>>;
  /** Since when each computer has had room, `${kind}:${id}` to epoch ms (w1944, RoomNow.since); absent: room counts at once. */
  roomSince?: Readonly<Record<string, number>>;
  /** How many more workers each computer with room takes, `${kind}:${id}` (w1944, RoomNow.slots); absent: room for every one. */
  roomSlots?: Readonly<Record<string, number>>;
  /**
   * w2358: why computer `id`'s room is not for single game work `w` (its last free sandbox held for an older pair run or for
   * timed work: Agents.pairHoldProblem, timedHoldProblem, as start_agent refuses it), or undefined.
   */
  roomHeld?: (id: string, w: WorkItem) => string | undefined;
  /** w11648: whether `w`, queued for the computers in `needs`, may go to `id` all the same, whose ffu slots stand empty (RoomNow.emptySlotLets). */
  emptySlotLets?: (id: string, w: WorkItem, needs: readonly string[]) => boolean;
  /**
   * Why a Queued pair run has no placement at all now (w4468, server/placement.ts pairNoPlacement), or undefined: it is then
   * Stalled with that reason, not Queued, since no freed sandbox can start it.
   */
  pairStuck?: (w: WorkItem) => string | undefined;
  /** Who each computer's room goes to first (w1944, roomShares), set by workLiveAll from `items` and roomSlots. */
  shares?: ReadonlyMap<string, RoomShare>;
  /** The urgent release build that paused this worker (w1841, server/buildPlans.ts pausedFor); undefined when none did. */
  buildHold?: (sessionId: string) => BuildHold | undefined;
  /** A machine's bench lock while a timed run holds it (w1841, MachineStats.benchLock); undefined when free or unknown. */
  benchLock?: (machineId: string) => BenchLock | undefined;
  /**
   * What workers wait for in their machines' queues now (w1949, shared/queueWaits.ts queueWaitsAll over the machines' stats):
   * a bench ticket not granted yet, a Unity slot, a sandbox editor's queued start. Undefined when unknown.
   */
  queueWaits?: readonly QueueWait[];
  now: number;
}

/** WORK_OPEN's statuses, and stalled: spelled out, since the web build takes only type imports from shared/types.ts. */
const LIVE = new Set<WorkItem['status']>(['new', 'question', 'queued', 'blocked', 'active', 'stalled']);
const live = (w: WorkItem) => LIVE.has(w.status);
const BUSY = new Set<SessionInfo['status']>(['running', 'starting']);

/**
 * When `sessionId` was last given this request, and how: `sent` (started or messaged with its work_id) or `linked`
 * (decide_work link, to a worker already on it). A link from before w418 has no record: the request's creation stands in.
 */
function linkOf(w: WorkItem, sessionId: string): { at: number; how: 'sent' | 'linked' } {
  const r = w.links?.[sessionId];
  return r ? { at: Date.parse(r.at) || 0, how: r.how } : { at: Date.parse(w.createdAt) || 0, how: 'sent' };
}

/**
 * The requests a worker's current turn serves: the one it was last sent (a start or a message with its work_id), and
 * those linked to it since (decide_work link: small reports sharing one worker). What the worker is turning to, not all it
 * has in hand: for what it holds, with the older requests it goes on with (w915), see holdsOf. Spend, the wrap-up, and
 * who a request waits on (stillOn) read this one.
 */
export function servedBy(sessionId: string, items: readonly WorkItem[]): Set<string> {
  const mine = items.filter((w) => live(w) && onRequest(w, sessionId)).map((w) => ({ w, l: linkOf(w, sessionId) }));
  const lastSent = Math.max(-1, ...mine.filter((x) => x.l.how === 'sent').map((x) => x.l.at));
  return new Set(mine.filter((x) => (x.l.how === 'sent' ? x.l.at === lastSent : x.l.at >= lastSent)).map((x) => x.w.id));
}

/** What a worker has of the open requests it was sent (w915): see holdsOf. */
export interface Holds {
  /** The requests its current turn serves: servedBy. */
  served: Set<string>;
  /** Every request it holds: those it serves, and those it was sent earlier and has not let go of. */
  held: Set<string>;
  /** Requests it set aside (`<id>: paused: …`), with the request it is on first ('' when unknown). */
  paused: Map<string, string>;
}

/**
 * The open requests worker `sessionId` holds (w915; w909 showed Stalled "its worker moved on to w911" while that worker was
 * mid-turn on w909's own PR, because only the request it was last sent counted). A worker holds a request when it was sent
 * it, the request is open, and the worker has not reported it DONE. Sending it a second request does not take the first
 * away: it shows Working while the worker is busy (a worker that goes on with both is the common case). Held stops when
 * the worker says DONE, writes `<id>: paused: …` (Paused, below), or was asked to wrap it up and said nothing about it
 * (`released`, WorkItem.setAside); being sent the request again, or the one it paused for closing, holds it again.
 * The request it serves now (servedBy) is held whatever else is recorded: a refused DONE leaves its worker on it.
 * `items` may be only the requests naming the worker in sessionIds (holdsIndex) when `byId` holds them all (w3843).
 */
export function holdsOf(sessionId: string, items: readonly WorkItem[], byId?: ReadonlyMap<string, WorkItem>): Holds {
  const served = servedBy(sessionId, items);
  const held = new Set(served);
  const paused = new Map<string, string>();
  let all = byId;
  for (const w of items) {
    if (served.has(w.id) || !live(w) || !onRequest(w, sessionId) || w.done?.[sessionId]) continue;
    const a = w.setAside?.[sessionId];
    if (a && (Date.parse(a.at) || 0) > linkOf(w, sessionId).at) {
      if (a.kind === 'released') continue;
      const first = a.for ? (all ??= new Map(items.map((x) => [x.id, x]))).get(a.for) : undefined;
      if (!a.for || (first && live(first) && !first.done?.[sessionId])) {
        paused.set(w.id, a.for ?? '');
        continue;
      }
    }
    held.add(w.id);
  }
  return { served, held, paused };
}

const NEEDS_PERSON =
  /\b(needs?|waiting (for|on)|blocked on) (your|a person'?s|a human'?s|the (user|owner|requester)'?s|human|their|his|her|ben'?s|lothsahn'?s) (decision|input|approval|answer|confirmation|go-?ahead|ok|call)\b|\b(please|can you|could you|should I) (decide|confirm|approve|choose|pick|tell me)\b|\bdecision needed\b|\bwhich (option|one) (do you|should)\b|\?\s*$/i;

/**
 * w11728: a turn agy ended with no final text again and again, after its nudges ran out (server/agyQuery.ts); the result
 * carries the last guard refusal, whose words are the guard's, never the worker's.
 */
const AGY_SILENT_END = /^stopped: error_during_execution: (\(agy ended the turn with no final text .*)/;
export const agySilentEnd = (result: string | undefined) => AGY_SILENT_END.exec((result ?? '').trim())?.[1];

/**
 * Whether a worker's last report ends asking a person to decide (its tail, as the cleanup reads reports). Never a guard's
 * refusal quoted in a silent end ("this needs a person's approval", w11728): the worker asked nobody anything.
 */
export const asksAPerson = (report: string | undefined) => !!report && !agySilentEnd(report) && NEEDS_PERSON.test(report.trim().slice(-600));

/**
 * The line of a report's end that asks the person (w1868: "17e0097f stopped asking for a decision" never said which): the
 * last line or sentence of its tail that asks, whole, without Markdown; undefined when none does on its own.
 */
export function askingLine(report: string | undefined): string | undefined {
  if (!report) return undefined;
  const tail = report.trim().slice(-1200);
  const lines = tail
    .split(/\n+/)
    .flatMap((l) => l.split(/(?<=[.!?])\s+(?=[A-Z])/))
    .map((l) => l.replace(/^[\s>*_#-]+|[*_`]+/g, '').trim())
    .filter((l) => l.length > 3);
  return lines.findLast((l) => NEEDS_PERSON.test(l));
}

/** Capitalised words after "waiting for" that are not a person. */
const NOT_A_PERSON = new Set(['ci', 'steam', 'steamworks', 'unity', 'github', 'ffbox', 'claude', 'windows', 'mac', 'linux', 'discord', 'apple', 'xcode', 'metal', 'rosetta', 'tailscale', 'portal', 'beast', 'max', 'nightly', 'build', 'release', 'deploy', 'master', 'develop', 'main', 'the', 'this', 'that']);
const WAITS = '(?:waiting (?:for|on)|waits (?:for|on)|blocked on|needs|requires)';
const WHAT_THEY_GIVE = "(?:decision|input|approval|answer|call|go-?ahead|ok|confirmation|reply|choice|pick|verdict|sign-?off|login|password|code|key)";
/** "(a person)", "needs a person", "a human must …": a person, not named. */
const A_PERSON = /\(\s*(?:a|the) (?:person|human)\s*\)|\b(?:needs?|requires?|waiting (?:for|on)|waits (?:for|on)|blocked on) (?:a|the) (?:person|human)\b|\b(?:a|the) (?:person|human) (?:must|needs to|has to|should|will need to)\b|\bhuman action\b/i;
/** "waiting for Ben to …", "needs Lothsahn's approval": a capitalised first name. */
const NAMED = new RegExp(`\\b${WAITS}\\s+([A-Z][a-z]{1,20})(?:\\s+to\\b|'s\\s+${WHAT_THEY_GIVE}\\b)`);
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The line of a worker's report about request `workId` that is not finished (w631: `w342: still open: …`, or `NOT DONE:
 * w342 …`), as written. The grammar of server/ledgerRules.ts `stillOpenIn`, kept here because the web build takes only
 * types from the server.
 */
function stillOpenLine(report: string, workId: string): string | undefined {
  const id = workId.toLowerCase();
  for (const m of report.matchAll(/^[\s*_>`-]*(?:NOT[ -]DONE:?\s*[*_`]*(w\d+)\b|(w\d+)[*_`]*\s*[:—–-]\s*[*_`]*\s*(?:still open|not done)\b).*$/gim)) {
    if ((m[1] ?? m[2]).toLowerCase() === id) return m[0].replace(/^[\s*_>`-]+/, '').trim();
  }
  return undefined;
}

/**
 * The backstop (w691): the worker's report says, on its "still open:" line for this request, that a person must act:
 * "(a person)", "needs a person", "waiting for Ben to log in", "needs Ben's approval". Only that line, only those words
 * ("waiting for CI to finish" is a machine, not a person), and only the report's tail, as asksAPerson reads it. `people`
 * are display names that count as a person besides a capitalised first name. The explicit declaration (SessionInfo.waitingOn)
 * is the real signal; this catches a worker that did not use it.
 */
export function personWaitIn(report: string | undefined, workId: string, people: readonly string[] = []): { who?: string; line: string } | undefined {
  if (!report) return undefined;
  const line = stillOpenLine(report.trim().slice(-2000), workId);
  return line ? personWaitOn(line, people) : undefined;
}

/**
 * Whether one line (a "still open:" line as written) waits on a person, by personWaitIn's words: who, or no who for "a
 * person". w2495: the ledger reads it before any wait it infers from a report (blockerWatch recordReportedWaits), so a
 * person's wait that names a product ("waiting on lothsahn to click Pause in FF Factory's tray") is never a deploy's.
 */
export function personWaitOn(line: string, people: readonly string[] = []): { who?: string; line: string } | undefined {
  const known = people.find((p) => new RegExp(`\\b${WAITS}\\s+${escapeRe(p)}(?:\\s+to\\b|'s\\s+${WHAT_THEY_GIVE}\\b)`, 'i').test(line));
  if (known) return { who: known, line };
  const named = NAMED.exec(line)?.[1];
  if (named && !NOT_A_PERSON.has(named.toLowerCase())) return { who: named, line };
  if (A_PERSON.test(line)) return { line };
  return undefined;
}

/** w1841 (b): a wait on the bug's reporter or a player: "waiting on the reporter X to answer", "FFBox passes the answer on". */
const OUTSIDE_WAIT =
  /\b(?:waiting|waits|wait) (?:for|on) (?:the |a |our |that )?(?:bug )?(?:reporter|player|players|tester)\b|\b(?:waiting|waits) (?:for|on) [^;]{0,80}?\b(?:answer|reply|respond)[^;]{0,20}\b(?:in|on) (?:the |their )?(?:discord|bug) thread\b|\bffbox (?:passes|relays|forwards|brings) (?:the|their|its) (?:answer|reply)\b/i;
const OUTSIDE_NAMED = /\b(reporter|player|tester)\s+(?!(?:to|in|on|and|or|answers?|replies|says)\b)([\w.-]{2,32})/i;
const OUTSIDE_ROLE = /\b(reporter|players?|tester)\b/i;
/** Who outside the team a line waits on: "the reporter Reteoteigam", "the player", "the reporter". */
export function outsideWho(text: string): string {
  const n = OUTSIDE_NAMED.exec(text);
  if (n) return `the ${n[1].toLowerCase()} ${n[2]}`;
  return `the ${OUTSIDE_ROLE.exec(text)?.[1].toLowerCase() ?? 'reporter'}`;
}
const WAITED_ON = /\b(?:waiting|waits|wait) (?:for|on) (?:the )?([A-Z][\w.-]{1,31})\b/;
/**
 * A still-open line that waits on the reporter or a player (w1841): who, or undefined. A line that names one of `team` (the
 * request's people) as the one it waits on ("waiting on Ben to answer in the Discord thread") is a person's wait.
 */
export function outsideWaitOf(line: string, team: readonly string[] = []): string | undefined {
  if (!OUTSIDE_WAIT.test(line)) return undefined;
  const named = WAITED_ON.exec(line)?.[1];
  if (named && team.some((p) => personKey(p) === personKey(named))) return undefined;
  if (OUTSIDE_ROLE.test(line)) return outsideWho(line);
  return named && !NOT_A_PERSON.has(named.toLowerCase()) ? named : 'the reporter';
}
/** A waiting_on_person declaration whose `who` is the reporter or a player, not one of the team (w1841). */
export const outsideDeclared = (d: Pick<NonNullable<SessionInfo['waitingOn']>, 'who' | 'what'>, team: readonly string[] = []) =>
  (OUTSIDE_ROLE.test(d.who) && !team.some((p) => personKey(p) === personKey(d.who))) || OUTSIDE_WAIT.test(d.what) || (/\b(?:discord|ffbox)\b/i.test(d.what) && !team.some((p) => personKey(p) === personKey(d.who)));

/**
 * w1841 (e): "needs the w1761 stills", "waiting for w1761's worker": the other request a line waits on (its words up to a
 * ; or ., or a "then": what follows it is the next step, not the wait). The request a report is addressed to ("For
 * w2396:") is no wait on it (w2405): w2401's "waiting for lothdesktop's exclusive bench ticket, then the "For w2396:"
 * report" waits on a bench lock, and read as a wait on w2396 it made a false cycle with w2396 (Blocked on that report)
 * that resumed w2396's worker for nothing, twice in five minutes.
 */
const WAITS_ON_WORK = /\b(?:needs?|waiting (?:for|on)|waits (?:for|on)|blocked on|until)\b((?:[^;.]|\.(?=\w)){0,140})/gi;
const ADDRESSEE = /\bfor\s+w\d+\b[*_`]*\s*[:—–]/gi;
/**
 * w2464: a request id counts only as a token of its own, not inside quotes or as part of a name or a path. w2463's pair
 * leg wrote `waiting for leg 1 (BEAST) to host "w2450-same-beast"` (a lobby name), the ledger read a wait on w2450, found a
 * cycle with w2450 (Blocked on w2463) and woke w2450's worker for nothing. "w2450's worker" and "w2450." still count.
 */
const QUOTED = /"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g;
/**
 * w3294: the request the work is for ("timing base vs fix for w3241") is no wait on it either, unless the "for" is the
 * wait's own ("waiting for w3241"). w3252's worker wrote "waiting on timed run tr_d4822d1546 (lothdesktop timing base vs
 * fix for w3241), first in line for the exclusive bench ticket", the ledger read a wait on w3241, and w3241 (Blocked on
 * w3252 reporting) resumed for nothing at 02:09 and 02:11 UTC on 2026-11-07 (server/ledgerRules.ts reportWaitsOn).
 */
const FOR_WHOM = /(?<!\b(?:waiting|waits)\s+)\bfor\s+w\d+\b(?:'s)?/gi;
const LONE_ID = /(?<![\w/\\.-])(w\d+)(?![\w/\\]|[-.]\w)/i;
export function requestWaitOf(line: string, selfId: string): string | undefined {
  const body = line.replace(/^\s*w\d+\s*[:—–-]\s*(?:still open|not done)\s*:?/i, '').replace(ADDRESSEE, ' ').replace(QUOTED, ' ').replace(FOR_WHOM, ' ');
  for (const m of body.matchAll(WAITS_ON_WORK)) {
    const id = LONE_ID.exec(m[1].split(/\bthen\b/i)[0])?.[1]?.toLowerCase();
    if (id && id !== selfId.toLowerCase()) return id;
  }
  return undefined;
}

/**
 * w6397: a wait on a follow-up the worker handed up (hand_up_requests, w2969), which has no id in the line because the worker
 * was never told one: cc0f9074 on w6096 wrote "w6096: still open: blocked on a fix for the flaky ffu-server gateway_standby
 * test (handed up), then CI on Final-Factory/ffu#1213" at 01:29 UTC on 2026-11-27, its follow-up was filed as w6254 that
 * minute, and w6096 sat Stalled 8 h after w6254 closed as done. Only a stated wait counts ("blocked on", "waiting for/on",
 * "waits for/on"; not "needs" or "until", which also describe work), and not a negated one ("not blocked on", "no longer
 * waiting on"). Its own clause, cut at a , ; . or "then", "and", "but", "not", must name the hand-up or follow-up. A bracket
 * counts only when it says nothing else ("(handed up)"): "blocked on CI (the follow-up is handed up separately)" is a wait
 * on CI. w6401 (the review of PR #1459) gated requests on such lines, and they showed Blocked, not Stalled.
 */
const HANDED_UP = /\bhand(?:ed)?[- ]?ups?\b|\bfollow[- ]?ups?\b/i;
const HAND_UP_WAIT = /\b(?:blocked on|waiting (?:for|on)|waits (?:for|on))\b([^;.]{0,140})/gi;
const HAND_UP_BRACKET = /^\s*(?:handed[- ]up|hand[- ]?up|(?:an?|the|my)?\s*follow[- ]?up(?: request)?(?: I handed up)?)\s*$/i;
const NEGATED = /(?:\b(?:not|never|no longer|nothing|none)|n't)\s+(?:(?:be|been|being|is|am|are|was|currently|yet|really)\s+)*$/i;
export function handUpWaitIn(line: string): boolean {
  const body = line
    .replace(/^\s*w\d+\s*[:—–-]\s*(?:still open|not done)\s*:?/i, '')
    .replace(QUOTED, ' ')
    .replace(/\(([^()]*)\)/g, (_, inner: string) => (HAND_UP_BRACKET.test(inner) ? ` ${inner} ` : ' '));
  for (const m of body.matchAll(HAND_UP_WAIT)) {
    if (NEGATED.test(body.slice(0, m.index))) continue;
    if (HANDED_UP.test(m[1].split(/,|\b(?:then|and|but|not)\b/i)[0])) return true;
  }
  return false;
}

/**
 * w6397: the follow-up a line waits on (handUpWaitIn) among those filed for `w`'s hand-up: the newest still open, or undefined
 * (none filed yet, all closed, or the line names no hand-up).
 */
export function handUpWaitRef(w: Pick<WorkItem, 'id' | 'handedUp'>, line: string, work: (id: string) => Pick<WorkItem, 'status'> | undefined): string | undefined {
  if (!w.handedUp?.filed.length || !handUpWaitIn(line)) return undefined;
  return [...w.handedUp.filed].reverse().find((id) => {
    const t = work(id);
    return !!t && id.toLowerCase() !== w.id.toLowerCase() && !['done', 'rejected', 'cancelled'].includes(t.status);
  });
}

/**
 * w7433: the follow-up a hand-up wait means when every one filed for it has closed and none is left to file: the newest
 * filed, or undefined. w5616's worker 2e0b7acb wrote "w5616: still open: blocked on the follow-up I handed up" at 09:34 UTC
 * on 2026-12-01; w7406, the only one it waited on, closed as done at 09:30. handUpWaitRef names only an open one, so no wait
 * was recorded and nothing resumed the worker for 2 h. Its resume names this one's outcome (Orchestrators.resumeClosedWait).
 */
export function handUpClosedRef(w: Pick<WorkItem, 'id' | 'handedUp'>, line: string, work: (id: string) => Pick<WorkItem, 'status'> | undefined): string | undefined {
  if (!w.handedUp?.filed.length || handUpsPending(w) > 0 || !handUpWaitIn(line)) return undefined;
  const filed = w.handedUp.filed.filter((id) => id.toLowerCase() !== w.id.toLowerCase() && !!work(id));
  if (!filed.length || filed.some((id) => !['done', 'rejected', 'cancelled'].includes(work(id)!.status))) return undefined;
  return filed[filed.length - 1];
}

/**
 * w2457: a wait on an FF Factory change, which only a portal deploy brings ("blocked on FF Factory letting lothdesktop grant
 * the exclusive ticket", "waiting for the portal fix to deploy"): w2434's worker said so at 03:44 UTC and sat idle until
 * 07:57, though the fix deployed at 04:28. Not a wait on CI or a pull request in the ff-factory repo ("blocked on CI on
 * Final-Factory/ff-factory#743"): its worker merges that itself.
 *
 * w5827: the wait (its words after "waiting on", "blocked on", "until" or "after", up to a ; or . or a "then") must say a
 * deploy or an update ("the portal deploy", "ff-factory #742 to deploy", "after the daemon update"), or wait on FF Factory
 * or the portal itself ("blocked on FF Factory letting …"). The repo's name alone is neither: w5786's worker 812c50cd wrote
 * "waiting on the independent review of ff-factory PR #1258 at 2856d777, then the merge", the ledger read a wait on a
 * portal deploy three times (17:17, 18:26, 18:55 UTC on 2026-11-25), and each deploy resumed it for nothing.
 */
const PORTAL_WAIT_LEAD = /\b(?:waiting (?:for|on)|waits (?:for|on)|blocked on|until|after)\b((?:[^;.]|\.(?=\w)){0,140})/gi;
const DEPLOY_WORD = /\b(?:re)?deploy(?:s|ed|ing|ment)?\b|\b(?:portal|daemon|ff[- ]?factory)(?:'s)?\s+(?:update|upgrade|rollout)s?\b/i;
/** FF Factory or the portal as the thing waited on, not as the repo a PR, CI run or review is in ("ff-factory PR #1258"). */
const FFF_ITSELF =
  /^\s*(?:the |an? |our |its |next )?(?:ff[- ]?factory|portal)(?:'s)?(?![\w/#-])(?!\s*#\d|\s+(?:prs?|pull requests?|repo|repository|ci|checks?|reviews?|issues?|branch|commits?|tests?|diff|code)\b)/i;
/**
 * w2495: a "<who> to <do>" before the product name is someone else acting, not FF Factory: w2443's worker wrote "waiting
 * on lothsahn to click Pause in FF Factory's tray on LothLaptop for the live test", the ledger read a wait on a portal
 * deploy, and lothsahn's answer was held for a deploy that never came. A person's wait (personWaitOn, with `people` the
 * request's people) is never a deploy's either.
 */
const SOMEONE_ACTS = /^\s*(?:the |a |an )?[A-Za-z][\w.'-]*\s+to\s+\w/i;
export function portalWaitIn(line: string, people: readonly string[] = []): boolean {
  if (personWaitOn(line, people)) return false;
  for (const m of line.matchAll(PORTAL_WAIT_LEAD)) {
    const wait = m[1].split(/\bthen\b/i)[0];
    if (FFF_ITSELF.test(wait)) return true;
    const d = DEPLOY_WORD.exec(wait);
    if (!d) continue;
    const before = wait.slice(0, d.index);
    if (!/\b(?:ci|checks?)\b/i.test(before) && !SOMEONE_ACTS.test(before)) return true;
  }
  return false;
}

/**
 * w11876: a timed leg's line that says its computer's guard refused its timed run, or that it waits to be moved for it
 * ("blocked on FF Factory guard (w1969/w2610) refusing unity-slot --bench exclusive on lothdesktop", "waiting to be moved to
 * lothlaptop for its timed run (w2610)"). Only asked of a timed leg; "blocked on FF Factory letting lothdesktop grant the
 * exclusive ticket" names no refusal and stays w2457's wait.
 */
export function timedRefusalIn(line: string): boolean {
  if (/\bwaiting to be moved\b/i.test(line)) return true;
  return /\b(?:refus(?:es|ed|ing|al)|not allowed|does not let)\b/i.test(line) && /\bw(?:1969|2610|11876)\b|\bexclusive\b|\btimed[ _](?:run|leg|place)\b/i.test(line);
}

/**
 * w3338: a line that says its worker stopped for low disk space on its machine, so the disk's recovery resumes it. On
 * 2026-11-07 lothdesktop's V: fell to 11 GB at 07:07Z and five workers ended their turns so: "paused for low disk",
 * "paused for low disk space", "paused for the disk warning", "waiting on disk space on lothdesktop", "waiting on enough
 * free space on V: to build the 1.0.0.41 player"; each sat Stalled with no gate, and nothing resumed them when 28 GB was
 * free again at 07:58Z. A wait or pause word, then the disk in a few words: never a line that only does disk work ("free
 * more disk space", a clean-up's own step).
 */
const DISK_WAIT = /\b(?:paused|pausing|waiting|waits?|blocked|held|holding|stopped|stopping)\b(?:\s+(?:on|for|by|until|because\s+of|due\s+to))?[^;.]{0,40}?\b(?:(?:low|free|enough|more)\s+(?:disk(?:\s+space)?|space)|disk\s+(?:space|warning|guard|critical|is\s+low|low)|the\s+disk\b)/i;
export function diskWaitIn(line: string, people: readonly string[] = []): boolean {
  return !personWaitOn(line, people) && DISK_WAIT.test(line);
}

/**
 * w2476: another worker of the same request a line waits on, by its session id ("waiting for worker 17cae99a's LothLaptop
 * leg") or as "the <X> leg" (X its machine or sandbox: "waiting on the LothLaptop leg"). w2448's worker b9cd085e said so at
 * 09:41 and 10:22 UTC, 17cae99a said DONE for its part at 10:43, and nothing resumed b9cd085e for 1.5 hours. `siblings`:
 * the other workers still on the request, each with the names its leg goes by (machine, sandbox).
 */
const WAITS_ON_WORKER = /\b(?:waiting (?:for|on)|waits (?:for|on)|blocked on|until)\b([^;.]{0,140})/gi;
export function siblingWaitOf(line: string, siblings: readonly { id: string; names: readonly string[] }[]): string | undefined {
  if (!siblings.length) return undefined;
  for (const m of line.matchAll(WAITS_ON_WORKER)) {
    const tail = m[1].split(/\bthen\b/i)[0];
    const byId = siblings.find((s) => new RegExp(`(?<![\\w-])${s.id}(?![\\w-])`, 'i').test(tail));
    if (byId) return byId.id;
    const leg = /\bthe (\S+?)(?:'s)? (?:client |host )?leg\b/i.exec(tail)?.[1]?.toLowerCase();
    if (!leg) continue;
    const named = siblings.filter((s) => s.names.some((n) => n && (n.toLowerCase() === leg || n.toLowerCase().split('/')[0] === leg)));
    if (named.length === 1) return named[0].id;
    if (/^(?:other|second|first)$/.test(leg) && siblings.length === 1) return siblings[0].id;
  }
  return undefined;
}

/**
 * w1841 (a): "waiting on BEAST's bench lock", "waits on the beast timed-run lock", "waiting on the bench lock on beast": the
 * machine named, or '' for its own. w9066: a wait on one timed run by its id ("waiting on timed run tr_bb9d7d3ff0 on
 * lothdesktop", w8831's worker on beast, 2026-12-12) is a wait for that run's result, which FF Factory delivers by itself:
 * no bench lock wait, and never one on the worker's own computer (it was told "beast's bench lock is free" five times).
 */
const BENCH_WAIT = /\b(?:waiting|waits|wait) (?:for|on) (?:the |a )?(?:(\w+)(?:'s)? )?(?:bench(?:[- ]lock| queue)|timed[- ]runs?(?:[- ]lock)?)\b(?! tr_)(?: on (?!(?:the|a|an|its|my|this|that)\b)(\w+))?/i;
export function benchWaitOf(line: string): string | undefined {
  const m = BENCH_WAIT.exec(line);
  return m ? (m[1] ?? m[2] ?? '').toLowerCase() : undefined;
}

/** w1841 (d): "waiting on the orchestrator to run the two-machine check": a wait on the orchestrator or the dispatcher. */
const ORCHESTRATOR_WAIT = /\b(?:waiting|waits|wait) (?:for|on) (?:the |my |its |ben'?s |lothsahn'?s )?(?:orchestrator|dispatcher)\b/i;
export const orchestratorWaitIn = (line: string) => ORCHESTRATOR_WAIT.test(line);
/**
 * w2870: a step only the orchestrator can take, as a still-open line says it: "waiting on the orchestrator to …", or the
 * orchestrator as the one who acts (w2833's worker a53036df, four reports from 05:24 UTC: "still open: the orchestrator runs
 * the live ffbox_activity demo for conversations 1487 and 1488 and sends the results to worker c6e1d6f2; workers don't have
 * those tools"). Not the worker's own work (ownWorkWait: a pair or two-machine check, a build, its CI), not a restart of its
 * host or tools (restartWait), not a pair run (request_pair), and not the dispatcher's: those keep their own nudges.
 */
const ORCHESTRATOR_ONLY_WAIT = /\b(?:waiting|waits|wait) (?:for|on) (?:the |my |its |your |[a-z]+'s )?orchestrator\b/i;
const ORCHESTRATOR_ACTS =
  /\b(?:the|my|its|your|[a-z]+'s) orchestrator(?: (?:must|needs to|has to|should|will|can|to|then|first))? (?:runs?|sends?|calls?|starts?|files?|passes?|relays?|posts?|fetch(?:es)?|reads?|asks?|tells?|forwards?|does|uses?|checks?|confirms?|pulls?|gets?|downloads?|uploads?)\b/i;
/**
 * w5895: a machine hold only the orchestrator can set, as a worker says it (w5814's worker 74e5a46e, 2026-11-26 03:42 UTC:
 * "It needs the hold set by the orchestrator"; workers have no hold tool, and the line matched neither form above).
 */
const ORCHESTRATOR_HOLD = /\b(?:hold|drain)\b[^.;]{0,60}?\b(?:set|lifted|placed|applied|done) by (?:the|my|its|your|[a-z]+'s) orchestrator\b|\b(?:the|my|its|your|[a-z]+'s) orchestrator(?: (?:must|needs to|has to|should|will|can|to|then|first))? (?:sets?|lifts?|holds?|drains?)\b/i;
const NOT_THE_ORCHESTRATORS = /\b(?:pair (?:run|check|worker)s?|two-machine|second machine|request_pair)\b/i;
export const orchestratorAskIn = (line: string) =>
  (ORCHESTRATOR_ONLY_WAIT.test(line) || ORCHESTRATOR_ACTS.test(line) || ORCHESTRATOR_HOLD.test(line)) && !NOT_THE_ORCHESTRATORS.test(line) && !ownWorkWait(line) && !restartWait(line);
/**
 * Work a worker does itself (w1841, w1685: "waiting on the orchestrator to run the two-machine check"): a pair or two-machine
 * check, a build, its CI, a test or audit run. Not a second machine's worker, which only the dispatcher starts.
 */
const OWN_WORK = /\bto (?:run|do|start|kick off|trigger|launch|finish|make) (?:the |a |my |its |our )?[^;.]{0,60}?\b(?:check|build|ci|tests?|audit|run|clips?|playtest|capture)\b/i;
export const ownWorkWait = (line: string) => ORCHESTRATOR_WAIT.test(line) && OWN_WORK.test(line) && !/\b(?:worker|sandbox|place|move)\b/i.test(line);

/**
 * A wait for someone to restart or reload the worker's own agent host, process, session or tools (w2625; w2618's worker
 * bcd8d4e5: "waiting on the orchestrator to restart my agent host on beast so the new tool list loads"). Nobody does that
 * by hand and none needs to: a worker's process starts again on its machine's code between turns by itself (w1166), in a
 * new agent host when its host runs other code or another tool list (w2625). A restart of Unity, the game or a build is
 * another thing.
 */
const RESTART_WORD = /\b(?:restart|reload|relaunch|respawn)(?:s|ed|ing)?\b/i;
const OWN_PROCESS = /\b(?:agent[- ]host|host|process|session|tool[- ]list|tools?|mcp(?:[- ]servers?)?)\b/i;
const NOT_MINE = /\b(?:unity|editor|game|player|steam|build)\b/i;
export const restartWait = (line: string) =>
  /\b(?:waiting|waits|wait|blocked|needs?|until)\b/i.test(line) && line.split(/;|\.\s/).some((c) => RESTART_WORD.test(c) && OWN_PROCESS.test(c) && !NOT_MINE.test(c));

/** A wait word, then within the clause a timing word: "waiting for a sandbox on m5 for the timed runs" (w1996). */
const WAIT_WORD = /\b(?:waiting|waits|wait|queued|held) (?:for|on)\b/i;
const TIMING_WORD = /\b(?:tim(?:ed|ing)|bench(?:mark)?s?|a\/b|exclusive|perf(?:ormance)?)\b/i;

/**
 * The computer a worker's still-open line waits on for timed work when that computer takes none (`noTimed`: id to why,
 * w1861; asked only for a line that waits for timed work, w11141), else undefined. w1789: d80ca173 on BEAST stopped with "still open: waiting for a sandbox on m5 for the timed
 * runs" while m5 took no timed runs (lothsahn, 2026-10-23: "The m5 should not be used for timing runs because Ben runs
 * stuff on it personally"), so nothing would ever bring it back (lothsahn's w1996 review, 2026-10-24).
 */
export function noTimedWaitOf(line: string, noTimed: () => Readonly<Record<string, string>>): string | undefined {
  const wait = WAIT_WORD.exec(line);
  if (!wait) return undefined;
  const rest = line.slice(wait.index);
  if (!TIMING_WORD.test(rest)) return undefined;
  return Object.keys(noTimed()).find((id) => new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(rest));
}

/**
 * w2969: a report that says follow-up requests are left to file and its worker could not file them: "I couldn't file the
 * five build requests myself, because none of my tools can create a request" (w2194's c68864ef, 2026-10-28 20:27 UTC; it
 * went nowhere, the request closed on a DONE two days later, and nothing filed the five stages until Ben asked on
 * 2026-11-03). Workers have no request_work (server/toolManifest.ts): such a report is follow-ups for the requester's
 * orchestrator to file. Returns the sentence that says it and how many requests it names (1 when it names no number).
 */
// w2977: only the worker saying it, in the first person: "I couldn't file the five build requests", "none of my tools
// can create a request". A description of the mechanism ("a worker that can't file a follow-up request now hands it up",
// w2969's own report), a third person ("someone must file") and a quote of an earlier report are not a hand-up: the
// hand_up_requests tool is the route, and this only catches a worker that wrote the sentence instead of calling it.
// w11811: a verb never follows an article or "other", "all": "read the open requests", "count other open requests".
const CANNOT_FILE =
  /\bI\s+(?:couldn'?t|could not|can'?t|cannot|can not|was unable to|am unable to|was not able to|am not able to|have no (?:way|tool) to)\s+(?:[\w-]+\s+){0,3}?(?<!\b(?:the|an?|any|all|every|each|other|its|their|those|these|this|that)\s+)(?:file|create|open|submit|raise|make(?!\s+(?:out|sense)\b))\s+(?:[\w-]+\s+){0,5}?(?<!pull |merge )(?:requests?|tickets?)\b|\bnone of my tools (?:can|could|lets? me) (?:file|create|open|submit|make)\b|\bI have no tool (?:to|that (?:can|could)) (?:file|create|open|submit) (?:a |any |new )?(?:work )?requests?\b/gi;
/** w2977: inside a quotation on its line (an odd number of quote marks before it) or a > quote line. */
function quotedAt(text: string, at: number): boolean {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const before = text.slice(lineStart, at);
  if (/^\s*>/.test(before)) return true;
  const straight = (before.match(/"/g) ?? []).length;
  const opens = (before.match(/\u201c/g) ?? []).length, closes = (before.match(/\u201d/g) ?? []).length;
  return straight % 2 === 1 || opens > closes;
}
const COUNT_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const FILE_COUNT = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:[\w-]+\s+){0,3}?(?:requests?|briefs?|stages?)\b/i;
/**
 * w11803: "open" also means read: "I couldn't open those three requests" (w100257, 2026-12-28) is about requests that exist
 * and was counted as three to file. So "open" with those/these/that/this, or with "above", "named" or an id right after,
 * hands up nothing, unless the words say they are to be filed ("those three follow-up requests", "the briefs are below").
 * w11811: so does "open" with "existing", with "themselves" after it ("I could not open those three requests themselves",
 * w100277), or with words that say it was to read them. A missed hand-up is worse than a false hold, so any sign that they
 * are still to be filed, in the sentence or the next one, or a list of them after a colon, counts it.
 * The other verbs (file, create, ...) only fit a request that does not exist yet: "I couldn't file those three requests" counts.
 */
const CREATES = /\b(?:file|create|submit|raise|make|an?|any|new)\b/i;
const POINTS_BACK = /\bopen\s.*\b(?:those|these|that|this|existing)\b/i;
const NAMED_AFTER = /^\s+(?:above|themselves|(?:(?:you|it|the brief) )?(?:name[sd]?|mention(?:s|ed)?|cite[sd]?)|\(?w\d+)\b/i;
// sentenceAt drops underscores, so read_work is "readwork" in it.
const TO_READ = /\bto (?:read|look at|check|inspect) (?:them|their|it|what)\b|\bto see (?:their|what|how|why|whether)\b|\bread_?work\b.*\b(?:refuse[sd]?|denie[sd])\b/i;
const TO_FILE = /\b(?:follow-?ups?|briefs|stages?|to file)\b|\b(?:someone|somebody|orchestrator)\b.*\b(?:must|should|needs? to|ha[sv]e? to)\b/i;
const STILL_TO_FILE =
  /\b(?:file|create|submit|raise) (?:them|it|these|those|one|each|all)\b|\b(?:must|should|needs? to|ha[sv]e? to|to) (?:still )?(?:file|create|submit|raise|be (?:filed|created|submitted|raised))\b/i;
const LIST_AFTER = /^\s*:[ \t]*\n/;
const opensExisting = (said: string, after: string, line: string, next: string) =>
  !CREATES.test(said) &&
  (POINTS_BACK.test(said) || NAMED_AFTER.test(after) || TO_READ.test(line)) &&
  !TO_FILE.test(line) && !STILL_TO_FILE.test(line) && !STILL_TO_FILE.test(next) && !LIST_AFTER.test(after);
/** The sentence around `at`: from the last sentence end or line break before it to the next one after it. */
function sentenceAt(text: string, at: number): string {
  const before = text.slice(0, at);
  const start = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? ')) + 1;
  const end = text.slice(at).search(/[.!?](?:\s|$)|\n/);
  return text.slice(start, end < 0 ? undefined : at + end + 1).replace(/[*_`]+/g, '').trim();
}
/** The sentence after the one around `at`, blank lines between them skipped. */
function sentenceAfter(text: string, at: number): string {
  const end = text.slice(at).search(/[.!?](?:\s|$)|\n/);
  const rest = end < 0 ? '' : text.slice(at + end + 1).trimStart();
  return rest && sentenceAt(rest, 0);
}
export function unfiledFollowUpsIn(report: string | undefined): { line: string; count: number } | undefined {
  const text = report ?? '';
  const m = [...text.matchAll(CANNOT_FILE)].find(
    (x) => !quotedAt(text, x.index) && !opensExisting(x[0], text.slice(x.index + x[0].length), sentenceAt(text, x.index), sentenceAfter(text, x.index)),
  );
  if (!m) return undefined;
  const line = sentenceAt(text, m.index);
  const n = FILE_COUNT.exec(line);
  const count = n ? (COUNT_WORDS[n[1].toLowerCase()] ?? Number(n[1])) : 1;
  return { line: line.slice(0, 600), count: Math.min(Math.max(count || 1, 1), 12) };
}

/** w4352: unfiled handed-up follow-ups are sent again to the requester's orchestrator this long after the hand-up (once). */
export const HAND_UP_RESEND_MS = 2 * 3_600_000;
/**
 * w5577: and this long after it they become a Waiting-on-input card for the person they were handed up to, once, to file
 * or drop. Until w5577 FF Factory filed them itself here (w4352), so a hijacked or careless worker could start paid work.
 */
export const HAND_UP_CARD_MS = 12 * 3_600_000;

/** w2969: how many of a request's handed-up follow-ups are still to file (0 when none, all filed, or dropped). */
export function handUpsPending(w: Pick<WorkItem, 'handedUp'>): number {
  const h = w.handedUp;
  if (!h || h.autoFiled || h.dropped) return 0;
  return Math.max(0, h.count - h.filed.length - (h.droppedItems?.length ?? 0));
}

/**
 * w2956: a still-open line that hands the dispatcher legs to start: "the dispatcher starts the ten rows above" (w2895's
 * planning worker 2d1ac9f7 at 05:14 UTC 2026-11-03; nothing started until a person's note at 11:57), "waiting on the
 * dispatcher to start rows M2.3 and M2.6", "for the dispatcher to open one leg per row". A [worker update] reaches only
 * the requester's orchestrators, so without this the dispatcher never had a turn for it (Orchestrators.dispatcherLegs).
 */
const DISPATCHER_STARTS =
  /\b(?:the |a |your )?dispatcher(?: (?:must|needs to|has to|should|will|can|to|then|now|first))? (?:starts?|opens?|launch(?:es)?|places?|spawns?|hands? out|fans? out|kicks? off)\b|\b(?:waiting|waits|wait) (?:for|on) (?:the )?dispatcher to (?:start|open|launch|place|spawn|hand out|fan out|kick off)\b|\b(?:start(?:ed)?|open(?:ed)?|launch(?:ed)?) by the dispatcher\b/i;
export const dispatcherAskIn = (line: string | undefined) => !!line && DISPATCHER_STARTS.test(line);

/**
 * w2956: a request's standing target of legs running at once, as its people wrote it: "Keep at least 8 to 10 rows running
 * at once" (Ben on w2895, 2026-11-02 23:26), "keep 6 workers going". The newest note that says one wins, else the brief.
 * `min` is what the ledger holds it to; undefined when nothing asks for one (an "aim for 6–8" is no standing ask).
 */
const KEEP_RUNNING =
  /\bkeep(?:ing)? (?:at least |about |around )?(\d{1,2})(?:\s*(?:to|-|–|or)\s*(\d{1,2}))? (?:\w+ ){0,2}?(?:rows?|workers?|legs?|agents?|sessions?)? ?(?:running|going|busy|in flight|working|active)\b/i;
export function standingTargetOf(w: Pick<WorkItem, 'brief' | 'notes'>): { min: number; max: number; words: string } | undefined {
  for (const text of [...(w.notes ?? []).map((n) => n.text).reverse(), w.brief]) {
    const m = KEEP_RUNNING.exec(text ?? '');
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (!(a > 0)) continue;
    return { min: Math.min(a, b), max: Math.max(a, b), words: m[0] };
  }
  return undefined;
}

/** "waiting on a Windows or Linux pair worker", "waits for another worker": a worker only the dispatcher can start (w1944). */
const WORKER_WAIT = /\b(?:waiting|waits|wait) (?:for|on) (?:a|an|the|another|its|my)\b[^;.]{0,60}?\bworker\b/i;

/**
 * What a worker's still-open line says it waits on when that is another request, the orchestrator or the dispatcher, or a
 * worker they must start (w1944), else undefined: nothing it can do in its sandbox until a message brings it back, so the
 * sandbox may go at once, as for a declared block (w890). 2026-10-23 21:57 to 22:45 UTC: d558ba14 held the m3's only
 * sandbox idle for 29 minutes with "w665: still open: waiting on a Windows or Linux pair worker to run `MP-lowore-pin-pair`
 * for PR #2340", called no blocked_on, and 18 requests waited Queued until its idle release.
 */
export function otherWorkWait(line: string, selfId: string): string | undefined {
  const id = requestWaitOf(line, selfId);
  if (id) return id;
  if (ORCHESTRATOR_WAIT.test(line)) return 'the orchestrator';
  if (WORKER_WAIT.test(line)) return 'a worker the dispatcher starts';
  return undefined;
}

/**
 * The newest "still open" line worker `s` wrote about request `w` (w1841): its last report's, or else its last report on it
 * in the request's log ("hh:mm worker <id>: w12: still open: …", or a wrap-up), while nothing about that worker came after
 * it there (a message sent to it, an answer passed on, a DONE, a block). A worker that went on to other work keeps what it
 * last said about this one.
 */
export function lastOpenLine(w: Pick<WorkItem, 'id' | 'log'>, s: Pick<SessionInfo, 'id' | 'lastResult'>, now: number): OpenLine | undefined {
  const own = s.lastResult ? stillOpenLine(s.lastResult.trim().slice(-2000), w.id) : undefined;
  if (own) return { line: own, logged: false };
  for (let i = w.log.length - 1; i >= 0; i--) {
    const l = w.log[i];
    if (!l.includes(s.id)) continue;
    const m = /^(\d\d):(\d\d) (?:wrap-up from )?worker (\S+): (.*)$/.exec(l);
    if (!m || m[3] !== s.id) return undefined;
    const line = stillOpenLine(m[4], w.id);
    if (!line) return undefined;
    // The log says only hh:mm (UTC): the last such time not after now.
    const d = new Date(now);
    d.setUTCHours(Number(m[1]), Number(m[2]), 0, 0);
    const at = d.getTime() > now ? d.getTime() - 86_400_000 : d.getTime();
    return { line, logged: true, at };
  }
  return undefined;
}

/** A worker's newest "still open" line on a request (lastOpenLine): from its last report, or from the request's log, with when. */
export interface OpenLine {
  line: string;
  logged: boolean;
  /** When a logged line was written (from its hh:mm); a report's own time is its session's (reportAt). */
  at?: number;
}

/**
 * "PR #12 merged; still open: <why>", the cleanup's own line (server/ledgerSweep.ts), newest first. A line that says
 * another PR is open is out of date once no PR is (w74's "PR #1002 is open" after #1002 merged): it is passed over.
 */
function followUpReason(w: WorkItem): string | undefined {
  for (let i = w.log.length - 1; i >= 0; i--) {
    const m = /PR #\d+ merged; still open: (.+)$/.exec(w.log[i]);
    if (m && !/^PR #\d+ is open\b/.test(m[1])) return m[1];
  }
  return undefined;
}

/**
 * w2217: a request still `new` (undecided) this long is offered to the dispatcher again, once (Orchestrators.undecidedBound),
 * and still undecided UNDECIDED_STALL_MS after that its live state is Stalled ("undecided for N min"), not Working.
 */
export const UNDECIDED_BOUND_MS = 15 * 60_000;
export const UNDECIDED_STALL_MS = 5 * 60_000;
/** w10691: a merged request with a step left and no worker to run it is Stalled this long after the merge or its worker's last act. */
export const FOLLOWUP_STALL_MS = 10 * 60_000;

const names = (rs: readonly { displayName: string }[]) => rs.map((r) => r.displayName);
const ago = (iso: string | undefined, now: number) => {
  const ms = now - (Date.parse(iso ?? '') || now);
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** When a worker wrote its last report (w1504): lastResultAt, else (a session older than that field) its last activity. */
export const reportAt = (s: Pick<SessionInfo, 'lastResultAt' | 'lastActivityAt'>) => Date.parse(s.lastResultAt ?? s.lastActivityAt) || 0;

/** The pull request numbers a line names: "PR #1699", "FinalFactory#1699", ".../pull/1699". */
const prsNamedIn = (line: string) => new Set([...line.matchAll(/(?:#|\/pull\/)(\d+)\b/g)].map((m) => Number(m[1])));
/** "Ben", "Ben (or his orchestrator)", "Ben Ryding": the first word, lower case, as a report names a person. */
const personKey = (name: string) => name.trim().toLowerCase().split(/[\s(,]/)[0];
const minute = (iso: string) => iso.slice(0, 16).replace('T', ' ');

/** The key of a worker's "still open" line as a wait on a person (server/needsYou.ts keys; one message per key). */
export const reportWaitKey = (sessionId: string, line: string) => `report:${sessionId}:${line.replace(/\s+/g, ' ').trim().slice(0, 300)}`;

/**
 * What makes waits on several requests ONE question (w1812): the same declaration of the same worker (its key names the
 * worker and when it declared), or the same "still open" line of the same worker's report with the request ids left out
 * ("w1767: still open: waiting on Ben to pick" and "w1768: still open: waiting on Ben to pick"). A dispatcher's question is
 * its request's own: undefined, never shared. Questions that differ keep their own keys and their own messages.
 */
export function questionShareKey(key: string): string | undefined {
  if (key.startsWith('declared:')) return key;
  if (key.startsWith('report:')) return key.replace(/\bw\d+\b:?/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return undefined;
}

/**
 * Whether a wait on a person, said at `at`, was answered on another request that carries the same question (w1812): one of
 * `who` added a note to it after `at`, or answered its [needs you] of the same question (`share`, questionShareKey) after
 * `at`. `others` are the requests held by the same worker that carry it. Why, or undefined.
 */
export function sharedWaitSettled(others: readonly Pick<WorkItem, 'id' | 'notes' | 'needsYou'>[], at: number, who: readonly string[], share: string | undefined): string | undefined {
  if (!share) return undefined;
  const a = answerAfter(others, at, who, share);
  return a && `${a.by} answered it on ${a.on}${a.note ? ' with a note' : ''} at ${minute(a.at)}`;
}

/**
 * The newest answer one of `who` gave after `at` on any of `items` (w1812): a note they added, or their answer to its
 * [needs you] (of the question `share` names, when given). Where, by whom, when, and the note's words.
 */
export function answerAfter(items: readonly Pick<WorkItem, 'id' | 'notes' | 'needsYou'>[], at: number, who: readonly string[], share?: string): { on: string; by: string; at: string; note?: string } | undefined {
  const people = new Set(who.map(personKey));
  const after = (iso: string | undefined) => (Date.parse(iso ?? '') || 0) > at;
  let best: { on: string; by: string; at: string; note?: string } | undefined;
  const take = (c: NonNullable<typeof best>) => {
    if (!best || Date.parse(c.at) > Date.parse(best.at)) best = c;
  };
  for (const x of items) {
    const note = [...(x.notes ?? [])].reverse().find((n) => n.own !== false && after(n.at) && people.has(personKey(n.by)));
    if (note) take({ on: x.id, by: note.by, at: note.at, note: note.text });
    const a = x.needsYou?.answered;
    // w11569: never what their orchestrator answered for them, whose name begins with theirs.
    if (a && !a.orchestrator && (!share || questionShareKey(x.needsYou!.key) === share) && after(a.at) && people.has(personKey(a.by))) {
      // Its words: the note it was answered with, on the request it was answered on (kept a moment before the answer).
      const on = items.find((i) => i.id === (a.on ?? x.id));
      const words = [...(on?.notes ?? [])].reverse().find((n) => after(n.at) && Date.parse(n.at) <= Date.parse(a.at) && people.has(personKey(n.by)));
      take({ on: a.on ?? x.id, by: a.by, at: a.at, ...(words ? { note: words.text } : {}) });
    }
  }
  return best;
}

/** The worker whose wait is weighed (w1841): its id, and whether another worker of the request took up what came at a time. */
export interface WaitingWorker {
  id: string;
  elsewhere: (at: number) => boolean;
}

/**
 * Whether a wait on a person, said at `at`, is settled since (w1504): one of `who` (display names, as WorkLive.waitsOn
 * says them) added a note to the request or answered its [needs you] after it, or a pull request of the request that
 * `line` names merged after it. Why, or undefined while the wait stands. A pull request not linked to the request is not
 * read: its state is not known here.
 */
export function personWaitSettled(w: Pick<WorkItem, 'notes' | 'needsYou' | 'prs'>, at: number, who: readonly string[], line: string, by?: WaitingWorker): string | undefined {
  const people = new Set(who.map(personKey));
  const after = (iso: string | undefined) => (Date.parse(iso ?? '') || 0) > at;
  // w1841: on a request with several workers, a note another worker took up (it reported after the note, the waiting one did
  // not) answered that worker, not this one (w1782: Ben's notes on item 2 went to 8ef702f6; ac694f80 still waited on his pick).
  // w1868: a note that answered some of several questions leaves the rest waiting (needsYou.answeredAsks): only the record's answer settles it.
  const partial = !!w.needsYou && !w.needsYou.answered && !!w.needsYou.answeredAsks?.length;
  // w4238: an owner's answer for the owner it waited on (w3606) settles it as theirs would (`for`): before, w4196, w4216
  // and w4125 kept showing "Waiting on input on Ben" after lothsahn answered, until the worker reported again.
  const answers = (x: { by: string; for?: string[] }) => people.has(personKey(x.by)) || (x.for ?? []).some((p) => people.has(personKey(p)));
  const note = partial ? undefined : [...(w.notes ?? [])].reverse().find((n) => n.own !== false && after(n.at) && answers(n) && !by?.elsewhere(Date.parse(n.at) || 0));
  if (note) return `${note.by} answered it with a note at ${minute(note.at)}`;
  const a = w.needsYou?.answered;
  const theirs = !by || !w.needsYou?.worker || w.needsYou.worker === by.id;
  // w11569: its project's orchestrator answered it, sent it back or closed it in the review: it waits on nobody.
  if (a?.orchestrator && theirs && after(a.at)) return `${a.by} settled it in the card review at ${minute(a.at)}`;
  if (a && theirs && after(a.at) && answers(a)) return `${a.by} answered it at ${minute(a.at)}`;
  const named = prsNamedIn(line);
  const pr = (w.prs ?? []).find((p) => p.state === 'merged' && named.has(p.number) && after(p.at));
  if (pr) return `PR #${pr.number}, which it names, merged at ${minute(pr.at!)}`;
  return undefined;
}

/**
 * w10691: the CI waits (a CI hold's included) that another open request records on a pull request open on `w` too, for a worker
 * on both. Read from there, never copied: the gate clears once and its worker is woken once.
 */
function sharedCiGates(w: WorkItem, workers: readonly SessionInfo[], items: Iterable<WorkItem>): { id: string; gates: NonNullable<WorkItem['blocked']>[] } | undefined {
  const refs = new Set((w.prs ?? []).filter((p) => p.state === 'open').map((p) => `${p.repo}#${p.number}`.toLowerCase()));
  if (!refs.size) return undefined;
  for (const x of items) {
    if (x.id === w.id || x.status !== 'blocked' || !workers.some((s) => x.sessionIds.includes(s.id) && onRequest(x, s.id))) continue;
    const gates = gatesOf(x).filter((g) => (g.kind === 'ci' || g.ciHold) && refs.has((g.ref ?? '').toLowerCase()));
    if (gates.length) return { id: x.id, gates };
  }
  return undefined;
}

/** Blocked on a thing (w643): the gates it records, each named, with what the first waits for and who set it. Time-only future gates sleep (w11865). */
function blockedLive(w: Pick<WorkItem, 'requestedBy'>, gates: readonly NonNullable<WorkItem['blocked']>[], now: number, where = '', unread?: (id: string) => string | undefined): WorkLive {
  const first = gates[0];
  const more = gates.length > 1 ? `; also ${gates.slice(1).map((g) => g.what).join('; ')}` : '';
  // w11865: waiting only on a future timestamp (no non-time blocker and every time readable) is Sleeping, not Blocked.
  if (gates.length && gates.every((g) => g.kind === 'time' && !clearedByHand(g)) && gates.some((g) => Date.parse(g.until!) > now)) {
    const latest = [...gates].sort((a, b) => Date.parse(b.until!) - Date.parse(a.until!))[0];
    const when = gatesName([latest], now);
    return { state: 'sleeping', why: `until ${when}: ${first.what}${more} (since ${ago(first.at, now)}, set by ${first.by})${where}` };
  }
  // w1094: what the blocker watch last read of a CI gate's checks, so a gate that is still open says why.
  const read = gates.find((g) => g.kind === 'ci' && g.read)?.read;
  const ci = read ? `; last read: ${read.text} (${ago(read.at, now)})` : '';
  // w2140: a deploy gate the automatic deploy holds on red CI cannot clear until that is fixed; it says so first.
  // w11534: a wait on a request of a ledger that could not be read says so.
  const lost = gates.map((g) => (g.kind === 'request' && g.ref ? unread?.(g.ref) : undefined)).find(Boolean);
  const held = gates.find((g) => g.kind === 'deploy' && g.held)?.held;
  const hold = held ? `${held.text} (since ${ago(held.at, now)}): ` : '';
  // w11654: a hold nothing clears by itself names who can, so it is not forgotten.
  const who = `${w.requestedBy.displayName}'s orchestrator`;
  const byHand = gates.filter(clearedByHand);
  const hand = byHand.length ? `; ${byHand.map((g) => (g.kind === 'lock' && g.ref) || g.what).join(', ')} never clears by itself: ${who}, the dispatcher or ${w.requestedBy.displayName} must clear it` : '';
  return { state: 'blocked', why: `${hold}${first.what}${more} (since ${ago(first.at, now)}, set by ${first.by})${where}${ci}${lost ? `; ${lost}, so it keeps waiting` : ''}${hand}`, waitsOn: gates.map((g) => (clearedByHand(g) ? `${who} or the dispatcher to clear ${(g.kind === 'lock' && g.ref) || g.what}` : gatesName([g], now))) };
}

/** w7751: a gate's Blocked line, with the follow-ups its worker handed up that still wait to be filed. */
function withHandUp(live: WorkLive, handUp: WorkLive | undefined): WorkLive {
  return handUp ? { ...live, why: `${live.why}; meanwhile ${handUp.why}` } : live;
}

/** Waiting on someone outside the team (w1841 (b)): the reporter or a player, through FFBox and Discord. */
/** w2870: Waiting on input on the requester's orchestrator, for a step only an orchestrator can take. */
const orchestratorLive = (w: Pick<WorkItem, 'requestedBy'>, worker: string, line: string): WorkLive => ({
  state: 'waiting',
  why: `${worker} waits on the orchestrator for a step workers have no tool for (sent to it once): "${line.slice(0, 160)}"`,
  waitsOn: [`${w.requestedBy.displayName}'s orchestrator`],
  worker,
  orchestrator: true,
  line,
});

/**
 * w4352: the hand-up's wait (WorkItem.handedUp), on the orchestrator of the person it was sent to, and from 12 h on (w5577)
 * on that person, as their card to file or drop them; undefined when none is pending. w6581: until the card, Working, not
 * Waiting on input: the orchestrator has it (file_follow_ups files or drops it), and lothsahn asked why w6534's row read
 * "waiting on input" when "it's yours".
 */
export function handUpLive(w: Pick<WorkItem, 'handedUp' | 'requestedBy' | 'requesters'>, now: number): WorkLive | undefined {
  const left = handUpsPending(w);
  const h = w.handedUp;
  if (!left || !h) return undefined;
  const to = handUpPerson(w);
  const them = left === 1 ? 'it' : 'them';
  const what = `${left} follow-up request${left === 1 ? '' : 's'} its worker ${h.worker} handed up ${ago(h.at, now)}`;
  if (h.card) {
    return {
      state: 'waiting',
      why: `${what} ${left === 1 ? 'is' : 'are'} still not filed: ${to.displayName} files ${them} or drops ${them}`,
      waitsOn: [to.displayName],
      worker: h.worker,
      handUpCard: true,
    };
  }
  const at = Date.parse(h.at) || now;
  const cardAt = new Date(at + HAND_UP_CARD_MS).toISOString();
  return {
    state: 'working',
    why: `${what}: ${to.displayName}'s orchestrator has ${them} to file or drop; left unfiled, ${left === 1 ? 'it becomes' : 'they become'} a card for ${to.displayName} to file or drop at ${cardAt.slice(11, 16)} UTC${cardAt.slice(0, 10) !== new Date(now).toISOString().slice(0, 10) ? ` on ${cardAt.slice(0, 10)}` : ''} (w5577)`,
    waitsOn: [`${to.displayName}'s orchestrator`],
    worker: h.worker,
    orchestrator: true,
    backlog: true,
  };
}

/** w5577: the person a request's follow-ups were handed up to (WorkHandedUp.to), else its requester. */
export function handUpPerson(w: Pick<WorkItem, 'handedUp' | 'requestedBy' | 'requesters'>): Requester {
  // w9032: handed on (update_work question_for): theirs, whoever it was handed up to.
  if (w.handedUp?.for) return w.handedUp.for;
  const to = w.handedUp?.to ?? [];
  return [w.requestedBy, ...w.requesters].find((r) => to.some((u) => u.toLowerCase() === r.userId.toLowerCase())) ?? w.requestedBy;
}

/** w5577: whether a request's hand-up is a person's card now (12 h unfiled): its follow-ups still pending and `card` set. */
export function handUpCardOf(w: Pick<WorkItem, 'handedUp'>): boolean {
  return !!w.handedUp?.card && handUpsPending(w) > 0;
}

const outsideLive = (worker: string, who: string, line: string): WorkLive => ({
  state: 'waiting',
  why: `${worker} waits on ${who} to answer through FFBox and Discord: "${line.slice(0, 160)}"`,
  waitsOn: [who],
  worker,
  outside: true,
  line,
});

/**
 * Blocked on a bench lock (w1841 (a)): the first of `workers` whose line (`lineOf`) waits on a bench lock that a timed run
 * holds now, on the machine it names or its own. A lock that is free is no wait: it is resumed (Agents.resumeBenchWaits).
 */
function benchedOf(workers: readonly SessionInfo[], lineOf: (s: SessionInfo) => string | undefined, f: Pick<WorkLiveFacts, 'benchLock' | 'now'>): WorkLive | undefined {
  if (!f.benchLock) return undefined;
  for (const s of workers) {
    const line = lineOf(s);
    const named = line !== undefined ? benchWaitOf(line) : undefined;
    if (named === undefined) continue;
    const machine = named || s.machineId?.split('/')[0].trim().toLowerCase();
    const lock = machine ? f.benchLock(machine) : undefined;
    if (!machine || !lock) continue;
    return { state: 'blocked', why: `${s.id} waits on ${machine}'s bench lock (held since ${ago(lock.since, f.now)}: ${lock.owner.slice(0, 120)}); its check-in, or FF Factory when the lock is free, brings it back`, waitsOn: [`${machine}'s bench lock`] };
  }
  return undefined;
}

/**
 * w1949: what worker `s` waits for in its machine's queues now: a bench ticket or a Unity slot of its own session, or, with
 * `editor`, its sandbox editor's start queued in the bench queue (the daemon's ticket, which names the sandbox only).
 */
function queueWaitOf(s: SessionInfo, f: Pick<WorkLiveFacts, 'queueWaits'>, editor: boolean): QueueWait | undefined {
  const waits = f.queueWaits;
  if (!waits?.length) return undefined;
  const own = waits.find((q) => q.session === s.id);
  if (own || !editor) return own;
  const [m, slot] = (s.machineId ?? '').split('/').map((x) => x.trim().toLowerCase());
  const sandbox = (s.machineSandbox ?? slot)?.trim().toLowerCase();
  const queued = m && sandbox ? waits.find((q) => (q.kind === 'editor' || q.kind === 'memory') && q.machine.toLowerCase() === m && q.sandbox?.toLowerCase() === sandbox) : undefined;
  if (queued) return queued;
  // Its editor start was refused for want of a slot (SessionInfo.editorRefused), and its machine still has none free.
  const r = s.editorRefused;
  const full = r && waits.find((q) => q.kind === 'full' && q.machine.toLowerCase() === r.machine.toLowerCase());
  return full && r ? { ...full, kind: 'refused', session: s.id, sandbox: r.sandbox, what: `its start of sandbox ${r.sandbox}'s editor, refused at ${r.at.slice(11, 16)} UTC (${r.why.split(';')[0].slice(0, 120)})` } : undefined;
}

/** Blocked on a queue (w1949): "Blocked on the exclusive bench lock on lothdesktop (held by w1908 / t00000911, 2 ahead in queue)". */
function queueLive(s: SessionInfo, q: QueueWait): WorkLive {
  // w10901: a computer without memory for its editor is a computer without room, so Queued, never Blocked
  if (q.kind === 'memory') {
    return { state: 'queued', why: `its sandbox ${q.sandbox}'s editor waits for memory on ${q.machine}: ${q.what}; it starts by itself once it fits, and ${s.id}'s check-in brings it back`, waitsOn: [q.on] };
  }
  const back = 'it shows Working again by itself once';
  const why =
    q.kind === 'slot'
      ? `${s.id} waits on ${q.machine} for ${q.what}; ${back} the slot is granted`
      : q.kind === 'editor'
        ? `its sandbox ${q.sandbox}'s editor start waits in ${q.machine}'s bench queue for ${q.what}; the editor starts by itself at its turn, and ${s.id}'s check-in brings it back`
        : q.kind === 'refused'
          ? `${s.id} waits for a Unity slot on ${q.machine}: ${q.what}; its check-in tries again, and it shows Working again by itself once ${q.machine} has a slot free`
        : `${s.id} waits in ${q.machine}'s bench queue for ${q.what}; ${back} the ticket is granted`;
  return { state: 'blocked', why, waitsOn: [q.on] };
}

/** The computers with room for `w` (of `wanted`, when named): those it can run on (`fits`), and those it cannot, with why. */
type RoomFacts = Pick<WorkLiveFacts, 'room' | 'agentRoom' | 'heldRoom' | 'reservedRoom' | 'roomFit' | 'roomSlots' | 'roomHeld' | 'emptySlotLets'>;

/**
 * The computers a Queued request waits for: its queuedFor.needs, except for a pair run not yet started (w4468), whose room is
 * its pair mark alone (legs, avoid, Steam, the Mac rule; shared/capacity.ts pairRoom). The dispatcher names the computers
 * that had room as it queued one, not where it may run: w4462 was queued for lothdesktop or beast while lothsahn played on
 * LothDesktop and BEAST was held, so neither its WRONG flag, the capacity ping nor the pair plan counted biscuit, and it sat
 * Queued until the dispatcher tried lothdesktop and biscuit by hand (it started at once).
 */
export function queuedNeeds(w: Pick<WorkItem, 'pair' | 'queuedFor'>): string[] | undefined {
  return w.pair && !w.pair.started ? undefined : w.queuedFor?.needs;
}

function roomFor(w: WorkItem, f: RoomFacts, wanted: readonly string[] | undefined, ffuPass: boolean | RoomShare | undefined = true) {
  const needs = wanted?.map((n) => n.toLowerCase());
  const kind = needsOf(w);
  // w6876: a held computer whose hold lets this request through (holdLetsThrough) is room for it.
  const through = (f.heldRoom ?? []).filter((h) => h.for.includes(kind) && holdLetsThrough(h.except, w.id)).map((h) => h.id);
  const known = kind === 'game' ? f.room : f.agentRoom;
  // A computer reserved for higher work (w1643) is room only for a request whose priority now reaches its level.
  const reserved = (f.reservedRoom ?? []).filter((r) => r.for.includes(kind) && (!needs?.length || needs.includes(r.id.toLowerCase())));
  const room = [...(known ?? []), ...through, ...reserved.filter((r) => admitsPriority(r.min, effectivePriority(w))).map((r) => r.id)].filter((id) => !needs?.length || needs.includes(id.toLowerCase()) || (!!f.roomFit?.[id]?.emptyFfuSlot && !!f.emptySlotLets?.(id, w, needs)));
  // w1944: a computer it cannot run on (a Mac for an MP scenario, the m5 for timed work) is no room for it, and says why.
  const unfit = room.map((id) => ({ id, why: unfitWhy(w, id, f.roomFit, needs) })).filter((x): x is { id: string; why: string } => !!x.why);
  // w2358: nor is room start_agent refuses it (a sandbox held for an older pair run or for timed work): w2363 read "beast has
  // room" at 09:05Z while start_agent refused beast/slot4, held for w2360's pair run until 09:23Z.
  if (f.roomHeld && kind === 'game' && !w.pair) for (const id of room) if (!unfit.some((u) => u.id === id)) {
    const why = f.roomHeld(id, w);
    if (why) unfit.push({ id, why });
  }
  let fits = room.filter((id) => !unfit.some((u) => u.id === id));
  // w7548: FFU work leaves a computer whose ffu build slots are all held to one it fits with a slot to take (soft: only then).
  // roomShares reads it against the room left instead (ffuPass false). With its share (ffuPass a RoomShare), the pass that
  // made, so the Queued line names the computer the share gives it. Not a pair run, whose legs need computers at once.
  if (ffuPass && !w.pair) {
    const ffu = ffuSlotsPass(w, fits, f.roomFit, ffuPass === true ? undefined : (ffuPass.ffuPassed ?? []));
    unfit.push(...ffu.passed);
    fits = ffu.ids;
  }
  return { needs, kind, known, reserved, unfit, fits };
}

/** Who a computer's room goes to (w1944): `gets`, the computer whose room it takes, or `ahead`, the work ahead that takes it. */
export interface RoomShare {
  gets?: string;
  ahead: string[];
  /**
   * w7548: the computers FFU work passed over here for one with an ffu slot to take, against the room left after the work
   * ahead of it (shared/capacity.ts ffuSlotsPass); the Queued line, the WRONG flag and decide_work queue read this pass.
   */
  ffuPassed?: { id: string; why: string }[];
}

const PRIORITY_RANK: Record<WorkItem['priority'], number> = { frantic: 0, urgent: 1, high: 2, normal: 3, low: 4 };

/**
 * Who each computer's room goes to first (w1944, lothsahn, 2026-10-24: "Why does the dispatcher say biscuit has room when
 * it's full?"). At 01:16Z biscuit had one free sandbox and 19 queued requests that could use it; every one read WRONG and
 * decide_work queue refused w1961 ("biscuit has room for w1961 now"), though the sandbox went to w1917, older. Here each
 * queued request, and each leg of another request held for named computers (w1863), in the order work starts (urgent
 * first, then the oldest: server/work.ts priorityThenAge, w1099), takes one of RoomNow.slots on a computer it fits, the
 * one with the most left. Keyed by request id (`<id>:leg` for a leg). `extra`: a request about to be queued, in its place
 * in that order. Undefined without slots (an older server): every computer's room is every request's, as before.
 */
export function roomShares(items: readonly WorkItem[], f: RoomFacts, extra?: { w: WorkItem; wanted?: readonly string[] }): Map<string, RoomShare> | undefined {
  if (!f.roomSlots) return undefined;
  const queue: { key: string; w: WorkItem; wanted?: readonly string[] }[] = items
    .filter((w) => live(w) && w.id !== extra?.w.id && (w.status === 'queued' || w.legs?.length))
    .map((w) => (w.status === 'queued' ? { key: w.id, w, wanted: queuedNeeds(w) } : { key: `${w.id}:leg`, w, wanted: (w.legs ?? []).flatMap((l) => l.needs) }));
  if (extra) queue.push({ key: extra.w.id, w: extra.w, wanted: extra.wanted });
  queue.sort((a, b) => PRIORITY_RANK[asWorkPriority(effectivePriority(a.w)) ?? 'normal'] - PRIORITY_RANK[asWorkPriority(effectivePriority(b.w)) ?? 'normal'] || a.w.createdAt.localeCompare(b.w.createdAt) || a.key.localeCompare(b.key));
  const left = new Map(Object.entries(f.roomSlots));
  // w11318: track free ffu build slots per machine across the pass so one free slot is not handed to several queued FFU requests.
  const ffuLeft = new Map<string, number>();
  for (const [id, fit] of Object.entries(f.roomFit ?? {})) {
    if (fit.ffuSlotsFree !== undefined) ffuLeft.set(id, fit.ffuSlotsFree);
  }
  const takers = new Map<string, string[]>();
  const out = new Map<string, RoomShare>();
  for (const e of queue) {
    const { kind, fits } = roomFor(e.w, f, e.wanted, false);
    // A computer without a count (a room list a test or an older reader gave) takes every one.
    const n = (id: string) => left.get(`${kind}:${id}`) ?? Infinity;
    const isFfu = !e.w.pair && isFfuCargoWork(e.w);
    // w7548/w11318: FFU work takes room left on a computer with an ffu slot to take before room on one whose slots are all held,
    // and respects remaining ffu build slots handed out earlier in this pass.
    const left0 = fits.filter((id) => n(id) > 0 && (!isFfu || (ffuLeft.get(id) ?? Infinity) > 0));
    const ffu = e.w.pair ? { ids: left0, passed: [] } : ffuSlotsPass(e.w, left0, f.roomFit);
    const open = ffu.ids.sort((a, b) => n(b) - n(a));
    const passed = ffu.passed.length ? { ffuPassed: ffu.passed } : {};
    // A pair run (w1945) takes one on each computer its legs need at once, or none.
    const pick = e.w.pair ? pairRoom(e.w, open, f.roomFit).pick : open.slice(0, 1);
    if (pick?.length) {
      for (const id of pick) {
        const k = `${kind}:${id}`;
        if (left.has(k)) left.set(k, left.get(k)! - 1);
        if (isFfu && ffuLeft.has(id)) ffuLeft.set(id, ffuLeft.get(id)! - 1);
        takers.set(k, [...(takers.get(k) ?? []), e.w.id]);
      }
      out.set(e.key, { gets: pick[0], ahead: [], ...passed });
    } else out.set(e.key, { ahead: [...new Set(fits.flatMap((id) => takers.get(`${kind}:${id}`) ?? []))], ...passed });
  }
  return out;
}

/** "needs lothlaptop, which is paused", one per pinned computer, when every computer `w` is pinned to is away; else undefined. */
export function pinnedAway(w: Pick<WorkItem, 'machinePin'>, f: Pick<WorkLiveFacts, 'away'>): string[] | undefined {
  const ids = w.machinePin?.ids ?? [];
  if (!ids.length || !f.away) return undefined;
  const away = ids.map((id) => [id, f.away![id.toLowerCase()]] as const);
  return away.every(([, a]) => a) ? away.map(([id, a]) => needsAwayText(id, a!)) : undefined;
}

/** "it goes first to w1917, ahead in the queue": why room a request fits is not its (w1944, roomShares). */
export const aheadText = (s: RoomShare) => `it goes first to ${s.ahead.length ? s.ahead.join(', ') : 'other work'}, ahead in the queue (urgent first, then the oldest)`;

/** The live state of one request, or undefined once it is closed. */
/**
 * Queued for capacity (w643), by the same room test as Capacity's ROOM/BUSY and decide_work queue (w1089), on what the
 * request needs (w1098): with a computer that could take it free, that is wrong, and says so (`roomOn`). `head` is what is
 * queued: the request, or a leg of it held for named computers while its own worker works elsewhere (w1863). `key`: its
 * entry in f.shares (roomShares).
 */
function queuedLive(w: WorkItem, f: WorkLiveFacts, wanted: readonly string[] | undefined, head: string, start = 'start it, or block it on what it waits for', key = w.id): WorkLive {
  // w7548: with its room share, the ffu pass the share made (against the room older work leaves), so both name one computer.
  const share = f.shares?.get(key);
  const { needs, kind, known, reserved, unfit, fits } = roomFor(w, f, wanted, share ?? true);
  const what = `for capacity${needs?.length ? ` on ${needs.join(' or ')}` : ''}`;
  const slot = kind === 'agent' ? 'an agent slot' : 'room';
  // w1944: and room that freed moments ago is the capacity ping's to bring, not yet a wrong Queued.
  const age = (id: string) => (f.roomSince ? f.now - (f.roomSince[`${kind}:${id}`] ?? f.now) : Infinity);
  // w7548: the computer its share gives it first, so the line leads with where it would start.
  const stood = fits.filter((id) => age(id) >= ROOM_STAND_MS).sort((x, y) => Number(y === share?.gets) - Number(x === share?.gets));
  const have = (ids: readonly string[]) => `${ids.join(', ')} ${ids.length > 1 ? 'have' : 'has'} ${slot}`;
  // w1945: a pair run is room only where enough computers it fits have room at once, one per leg.
  const short = w.pair ? pairRoom(w, fits, f.roomFit).short : undefined;
  if (w.pair && short) return { state: 'queued', why: `${head} ${what} (${pairText(w.pair)}): ${short}${unfit.length ? `; ${unfit.map((u) => `${u.id} has ${slot} but cannot take it: ${u.why}`).join('; ')}` : ''}` };
  // w1944: room that work ahead of it in the queue takes is not its: it waits rightly, and says for whom.
  if (fits.length && share && !share.gets) return { state: 'queued', why: `${head} ${what}; ${have(fits)}, but ${aheadText(share)}: it starts when more frees` };
  if (stood.length && !(w.pair && pairRoom(w, stood, f.roomFit).short)) {
    return { state: 'queued', why: `${head} ${what}, but ${have(stood)}: the dispatcher should ${w.pair ? (w.pair.legs === 1 ? 'start its one leg (start_agent with sandbox alone)' : `start its ${w.pair.legs} legs together (start_agent with pair_sandboxes)`) : start}`, roomOn: stood };
  }
  if (fits.length) {
    // w1945: a pair has room for all its legs only since the last of them freed.
    const mins = (w.pair ? Math.min : Math.max)(...fits.map((id) => Math.floor(age(id) / 60_000)));
    return { state: 'queued', why: `${head} ${what}; ${have(fits)} since ${mins} min ago: the capacity ping brings it to the dispatcher` };
  }
  const held = (f.heldRoom ?? []).filter((h) => h.for.includes(kind) && (!needs?.length || needs.includes(h.id.toLowerCase())) && !holdLetsThrough(h.except, w.id));
  const reservedWhy = reservedText(reserved, kind, effectivePriority(w), slot);
  const heldWhy = `${held.length ? `; ${held.map((h) => `${h.id} has ${slot} but is held (${h.why})`).join('; ')}` : ''}${reservedWhy ? `; ${reservedWhy}` : ''}${unfit.length ? `; ${unfit.map((u) => `${u.id} has ${slot} but cannot take it: ${u.why}`).join('; ')}` : ''}`;
  // w3507: the sandbox FF Factory frees for it from lower-priority work, or why none may be taken (server/priorityReclaim.ts).
  const reclaim = w.reclaim && key === w.id ? `; ${w.reclaim.text}` : '';
  // w10898: the plain words first; the computers' own reasons follow.
  const lacks = ffuMissingText(w, f.roomFit, needs, held.map((h) => h.id));
  return { state: 'queued', why: `${head} ${what}${lacks}${known ? ': no computer that could take it has ' + slot : ''}${heldWhy}${reclaim}` };
}

/**
 * A request not decided yet (`new`), as Queued (w9482, lothsahn: "If they're queued why are they working in the dispatchers
 * view?"): no worker, no sandbox, only its [work request] in the dispatcher's pile, so nothing works on it. It was Working
 * since w643, and a backlog of ~150 FFU fixes the dispatcher worked through a few a turn showed as 150 Working beside ~19
 * live workers. Its line says what it waits for: the dispatcher's decision, and the room a computer it could take has (an
 * agent slot, a game sandbox; an FFU build slot when all of a computer's are held, ffuSlotsPass). No `roomOn`: the WRONG flag
 * is for work the dispatcher queued beside room; one it has not decided turns Stalled past the bound (w2217) instead.
 */
function undecidedLive(w: WorkItem, f: WorkLiveFacts): WorkLive {
  const head = `waiting for the dispatcher to decide it, since ${ago(w.updatedAt, f.now)}`;
  const { kind, known, fits, unfit } = roomFor(w, f, undefined);
  if (!known) return { state: 'queued', why: head };
  const slot = kind === 'agent' ? 'an agent slot' : 'room';
  if (fits.length) return { state: 'queued', why: `${head}; ${fits.join(', ')} ${fits.length > 1 ? 'have' : 'has'} ${slot} for it` };
  const cannot = unfit.length ? `; ${unfit.map((u) => `${u.id} has ${slot} but cannot take it: ${u.why}`).join('; ')}` : '';
  return { state: 'queued', why: `${head}; no computer that could take it has ${slot} now${ffuMissingText(w, f.roomFit, undefined, (f.heldRoom ?? []).map((h) => h.id))}${cannot}` };
}

/**
 * A request's legs held for named computers (w1863, WorkItem.legs), as Queued, or undefined without one. Its own status is
 * another matter (active: its worker works elsewhere), so this is read before the states a worker's turn would give it.
 */
function legLive(w: WorkItem, f: WorkLiveFacts): WorkLive | undefined {
  if (!w.legs?.length || w.status === 'queued') return undefined;
  const since = w.legs.map((l) => minute(l.at).slice(11)).join(', ');
  const head = `its leg${w.legs.length > 1 ? 's' : ''} (since ${since} UTC; its own worker elsewhere) queued`;
  return queuedLive(w, f, w.legs.flatMap((l) => l.needs), head, 'start a worker for it there', `${w.id}:leg`);
}

/**
 * Sleeping (w2428, w11865): no worker of the request is mid-turn or running a background job / bench ticket, and the
 * earliest pending check-in still ahead is a timer-only wait (either a live idle worker between turns on `wake_me` or a
 * stopped worker waiting on its check-in without a daemon-restart hold or queued message). Undefined when any worker is
 * running a job or the check-in is already due (within OVERDUE_MS grace: Working until it fires).
 */
function sleepingOf(mine: readonly SessionInfo[], f: Pick<WorkLiveFacts, 'queuedSend' | 'now'>, sharedWith: (list: readonly SessionInfo[]) => string): WorkLive | undefined {
  if (mine.some((s) => { const a = agentState(s, undefined, f.now); return a.state === 'between_turns' && a.kind === 'job'; })) return undefined;
  const sleepers = mine.filter((s) => {
    const a = agentState(s, undefined, f.now);
    const queued = f.queuedSend?.(s.id) ?? s.queuedSend;
    if (!s.wakeAt || Date.parse(s.wakeAt) <= f.now || queued) return false;
    if (a.state === 'between_turns' && a.kind === 'timer') return true;
    return a.state === 'stopped' && !!a.resumes?.startsWith('check-in') && !a.held;
  });
  if (!sleepers.length) return undefined;
  const first = [...sleepers].sort((a, b) => Date.parse(a.wakeAt!) - Date.parse(b.wakeAt!))[0];
  const a = agentState(first, undefined, f.now);
  const when = utcTime(first.wakeAt!, f.now);
  if (a.state === 'stopped') {
    const keeps = !!first.machineSandbox && holdsSandbox(first, f.now);
    return {
      state: 'sleeping',
      why: keeps
        ? `until ${when} at ${first.id}'s check-in; it is stopped (keeps its sandbox)${sharedWith([first])}`
        : `until ${when} at ${first.id}'s check-in; it is stopped and holds no sandbox, agent slot or job`,
    };
  }
  const note = a.waitsOn && a.waitsOn.includes(': ') ? a.waitsOn.slice(a.waitsOn.indexOf(': ')) : '';
  return { state: 'sleeping', why: `until ${when} at ${first.id}'s check-in${note}; idle between turns${sharedWith([first])}` };
}

/** How long a move off a computer away past the grace (w2544, WorkItem.awayMove) stays on the request's live line. */
export const AWAY_MOVE_SHOWN_MS = 60 * 60_000;

/** A request's live state (list_work, the page), with its recent move off an away computer (w2544) said after why. */
export function workLive(w: WorkItem, f: WorkLiveFacts, holdsFor?: (sessionId: string) => Holds): WorkLive | undefined {
  const l = workLiveRaw(w, f, holdsFor);
  if (!l?.waitsOn?.length) return l;
  const on = [...new Set(l.waitsOn.map((n) => canonicalPerson(n, f.people, [w.requestedBy, ...w.requesters])))];
  return on.length === l.waitsOn.length && on.every((n, i) => n === l.waitsOn![i]) ? l : { ...l, waitsOn: on };
}

/**
 * w9032: a person's name as every count and filter writes it: the portal's display name for a name or user id that is one of
 * its people's (any case), else that of a requester it names, capitalised as a display name is ("ben" → "Ben"). Anything
 * else (a machine, "a reviewer", a player) as it was.
 */
export function canonicalPerson(name: string, people: readonly { userId: string; displayName: string }[] | undefined, requesters: readonly Requester[] = []): string {
  const n = name.trim().toLowerCase();
  const p = people?.find((x) => x.userId.toLowerCase() === n || x.displayName.toLowerCase() === n) ?? requesters.find((x) => x.userId.toLowerCase() === n || x.displayName.toLowerCase() === n);
  if (!p) return name;
  const shown = (people ? p.displayName : requesters.map((x) => x.displayName).find((d) => d.toLowerCase() === p.displayName.toLowerCase() && d !== d.toLowerCase())) ?? p.displayName;
  return /^[a-z]/.test(shown) ? shown[0].toUpperCase() + shown.slice(1) : shown;
}

/** w11569: a request whose question its project's orchestrator still checks waits on no person yet: Working, on that orchestrator. */
function inReviewLive(w: WorkItem, f: WorkLiveFacts, l: WorkLive | undefined): WorkLive | undefined {
  if (l?.state !== 'waiting' || l.outside || l.orchestrator || l.handUpCard) return l;
  const s = l.worker ? f.session(l.worker) : undefined;
  if (s?.status === 'waiting_permission') return l;
  const d = s?.waitingOn;
  // Declared, and its card not made yet (the turn's end makes it): a minute at most, so a lost one still shows.
  const coming = !!d && d.review === 'pending' && f.now - (Date.parse(d.at) || 0) < CARD_PENDING_MS + Math.max(0, (Date.parse(s!.lastActivityAt) || 0) - (Date.parse(d.at) || 0)) && w.needsYou?.key !== `declared:${s!.id}:${d.at}`;
  if (!cardHeld(w) && !coming) return l;
  const by = w.cardReview?.state === 'held' ? `${w.cardReview.reviewer.displayName}'s orchestrator` : "the project's orchestrator";
  return { state: 'working', inReview: true, why: `its question is being checked by ${by} before anyone sees it` };
}

function workLiveRaw(w: WorkItem, f: WorkLiveFacts, holdsFor?: (sessionId: string) => Holds): WorkLive | undefined {
  const l = inReviewLive(w, f, workLiveOf(w, f, holdsFor));
  const m = w.awayMove;
  if (!l || !m || f.now - Date.parse(m.at) > AWAY_MOVE_SHOWN_MS) return l;
  return { ...l, why: `${l.why}; ${m.line} at ${m.at.slice(11, 16)} UTC (w2544)` };
}

function workLiveOf(w: WorkItem, f: WorkLiveFacts, holdsFor?: (sessionId: string) => Holds): WorkLive | undefined {
  if (!live(w)) return undefined;
  const holds = holdsFor ?? ((sid: string) => holdsOf(sid, f.items));
  // w6309: its workers are the ones on it (onRequest), not one moved off it that a merge listed again.
  const workers = w.sessionIds.filter((id) => onRequest(w, id)).map((id) => f.session(id)).filter((s): s is SessionInfo => !!s);
  // Mine: the workers that hold it, serving it now or not (w915). Only the report- and message-based signals below read
  // `serving`: what a worker said last, and what waits to be sent it, is about the request it is on now.
  const mine = workers.filter((s) => holds(s.id).held.has(w.id));
  const serving = mine.filter((s) => holds(s.id).served.has(w.id));
  const others = workers.filter((s) => !mine.includes(s));
  const movedTo = (s: SessionInfo) => [...holds(s.id).served][0];
  const sharedWith = (list: readonly SessionInfo[]) => {
    const ids = [...new Set(list.flatMap((s) => [...holds(s.id).held]))].filter((id) => id !== w.id).sort();
    return ids.length ? `, shared with ${ids.join(', ')}` : '';
  };

  // Working: one of its workers is mid-turn on it, or FFBox runs it. Not one whose agent host never started (w691): an
  // older daemon went on reporting it mid-turn, and nothing runs.
  const busy = mine.filter((s) => BUSY.has(s.status) && !s.hostFailure);
  if (busy.length) {
    // w1949: mid-turn in a queue (`bench_queue.py run`, `unity-slot run`, its editor gate) is Blocked on it, by the queue's
    // own state its daemon reports; Working again once it is granted. Working while any busy worker of it waits on nothing.
    const queued = busy.map((s) => ({ s, q: queueWaitOf(s, f, false) }));
    if (queued.every((x) => x.q)) return queueLive(queued[0].s, queued[0].q!);
    const tool = busy.find((s) => s.activeTool)?.activeTool;
    // w61: a worker whose daemon still fetches its message's attachments says so, with how much.
    const fetching = busy[0].status === 'starting' && isFetchingDetail(busy[0].statusDetail) ? ` (${busy[0].statusDetail})` : '';
    return withMachines({ state: 'working', why: `${busy.map((s) => s.id).join(', ')} ${busy[0].status === 'starting' ? `starting${fetching}` : 'mid-turn'}${tool ? `, in ${tool.name} since ${ago(tool.since, f.now)}` : ''}${sharedWith(busy)}` }, busy);
  }
  if (w.ffbox && (w.ffbox.state === 'sent' || w.ffbox.state === 'accepted')) return { state: 'working', why: `on FFBox${w.ffbox.conversation ? ` (conversation ${w.ffbox.conversation})` : ''}` };

  // w1863: a leg held for a named computer that has room now is wrong whatever else the request is doing: said first.
  const leg = legLive(w, f);
  if (leg?.roomOn) return leg;

  // Waiting on input: a person must approve, answer, decide or allow something.
  if (w.approval?.state === 'pending') return { state: 'waiting', why: heldForGame(w) ? `a change to the game waiting for a reviewer to approve or decline it (${w.approval.why})` : 'an intake request waiting for a reviewer to approve or decline it', waitsOn: ['a reviewer'] };
  if (w.question) return { state: 'waiting', why: `${w.question.by ? `the question ${w.question.by} handed to ${names(questionFor(w)).join(', ')}` : "the dispatcher's question"}: ${w.question.text}`, waitsOn: names(questionFor(w)) };
  if (w.flag) return { state: 'waiting', why: `${w.flag.kind === 'error' ? 'an error the ledger cleanup escalated' : 'a design question'}: ${w.flag.text}`, waitsOn: names(w.flag.for) };
  const asking = mine.find((s) => s.status === 'waiting_permission');
  if (asking) {
    const p = asking.pendingPermissions[0];
    return { state: 'waiting', why: `${asking.id} waits for permission${p ? ` to use ${p.toolName}` : ''}`, waitsOn: names(asking.requestedBy ? [asking.requestedBy] : w.requesters), worker: asking.id };
  }

  // w4352: follow-up requests its worker handed up wait for the requester's orchestrator to file or drop them (w2969):
  // Working, on that orchestrator, as its backlog, not on a person (w6581); 12 h after the hand-up they become that
  // person's card (w5577), Waiting on input on them. w7751 (lothsahn: "Why do a bunch of blocked tasks show under the
  // working category?"): a request the dispatcher Blocked on a gate stays Blocked on it while its follow-ups wait to be
  // filed (w7744 read "Working on lothsahn's orchestrator" while its worker sat stopped on CI for ff-factory PR #1861); the
  // gate's line names them. The card still wins: it is a person's to answer.
  const handUp = handUpLive(w, f.now);
  if (handUp && (handUp.state !== 'working' || !(w.status === 'blocked' && gatesOf(w).length))) return handUp;

  // Blocked on its machine (w691): a worker's message found no agent host to run in. Nothing runs for it, whatever its
  // status says; it unblocks when a host starts (its first event), and the dispatcher is told it failed.
  const dead = mine.find((s) => s.hostFailure);
  if (dead) return { state: 'blocked', why: `${dead.id}: ${hostFailureText(dead)} (${dead.hostFailure!.error.slice(0, 120)}; ${ago(dead.hostFailure!.at, f.now)})`, waitsOn: [dead.machineId ?? 'its machine'] };

  // A person-wait stands until that person answers the request or a pull request it names merges (w1504), and, on a
  // request Blocked on a thing, only while it is newer than the newest gate: a gate set after it is what it waits on now.
  const gates = gatesOf(w);
  const gatedAt = w.status === 'blocked' && gates.length ? Math.max(...gates.map((g) => Date.parse(g.at) || 0)) : undefined;
  // w1812: and until that person answers the same question on another request the same worker holds (`others`).
  const stands = (at: number, who: readonly string[], line: string, others: readonly WorkItem[] = [], share?: string, by?: WaitingWorker) =>
    (gatedAt === undefined || at > gatedAt) && !personWaitSettled(w, at, who, line, by) && !sharedWaitSettled(others, at, who, share);
  // w1841: another worker of the request reported after a time and this one did not: what came then went to that one.
  const waiting = (s: SessionInfo): WaitingWorker => ({ id: s.id, elsewhere: (t) => reportAt(s) <= t && workers.some((o) => o.id !== s.id && reportAt(o) > t) });
  const team = [...new Set([w.requestedBy, ...w.requesters].map((r) => r.displayName))];
  const heldWith = (s: SessionInfo) => (f.ledger?.near([s.id]) ?? f.items).filter((x) => x.id !== w.id && live(x) && onRequest(x, s.id) && !x.done?.[s.id]);

  // Waiting on a person, declared (w691): the worker says only a person can move it on, and who. A check-in it set as
  // well does not make it Working: no wake-up moves a person.
  const whoOf = (d: NonNullable<SessionInfo['waitingOn']>) => {
    const who = d.who.split(/\s*(?:,|&|\band\b)\s*/i).map((x) => x.trim()).filter(Boolean);
    return who.length ? who : names(w.requesters);
  };
  // A declaration that names no request is on every request its worker holds: one question (w1812).
  const declared = mine.find(
    (s) =>
      s.waitingOn &&
      (!s.waitingOn.request || s.waitingOn.request.toLowerCase() === w.id.toLowerCase()) &&
      stands(Date.parse(s.waitingOn.at) || 0, whoOf(s.waitingOn), s.waitingOn.what, s.waitingOn.request ? [] : heldWith(s), `declared:${s.id}:${s.waitingOn.at}`, waiting(s)),
  );
  if (declared) {
    const d = declared.waitingOn!;
    // w1841 (b): the reporter or a player, outside the team: FFBox passes their answer on; nobody's orchestrator is asked.
    const outside = outsideDeclared(d, team);
    return { state: 'waiting', why: `${declared.id} waits on ${d.who}${outside ? ' (through FFBox and Discord)' : ''}: ${d.what} (since ${ago(d.at, f.now)})`, waitsOn: whoOf(d), worker: declared.id, ...(outside ? { outside: true } : {}) };
  }

  // Working, between turns (w475, w643): a worker on it has its own work still going (a background job such as CI or a
  // build, or a check-in it set) and comes back to it by itself, also when stopped until that check-in (w509, w640).
  // Not Waiting: nobody else needs to act.
  const comingAll = mine.flatMap((s) => { const a = comesBackByItself(s, f.now); return a ? [{ s, a }] : []; });
  const coming = comingAll.find((x) => x.a.kind === 'job') ?? comingAll[0];
  // Its last report says a person must act (w691, the backstop): the check-in it set does not make it Working. A job
  // still running (CI, a build) does: work goes on meanwhile.
  const people = team;
  // w9032 (w8486): blocked only on other requests since after a worker's report, that report's person-wait is spent: the
  // request was handed on to wait for them (blocked_on, decide_work block), so it is Blocked, never Waiting on that person.
  const gatedSince = w.status === 'blocked' && gates.length && gates.every((g) => g.kind === 'request') ? Math.max(...gates.map((g) => Date.parse(g.at) || 0)) : 0;
  const spent = (s: SessionInfo) => gatedSince > 0 && reportAt(s) <= gatedSince;
  const said = mine
    .map((s) => ({ s, p: personWaitIn(s.lastResult, w.id, people) }))
    .find((x) => {
      // w1841: a line that waits on the reporter or a player is theirs (outsider, below), not a person's of the team.
      if (!x.p || outsideWaitOf(x.p.line, people) || spent(x.s)) return false;
      // w1812: the same line on another request this worker holds is the same question.
      const share = questionShareKey(reportWaitKey(x.s.id, x.p.line));
      const others = heldWith(x.s).filter((o) => {
        const l = personWaitIn(x.s.lastResult, o.id, people)?.line;
        return !!l && questionShareKey(reportWaitKey(x.s.id, l)) === share;
      });
      return stands(reportAt(x.s), x.p.who ? [x.p.who] : names(w.requesters), x.p.line, others, share, waiting(x.s));
    });
  if (said && !(coming && coming.a.kind === 'job')) return { state: 'waiting', why: `${said.s.id}'s report says a person must act: "${said.p!.line.slice(0, 160)}"`, waitsOn: said.p!.who ? [said.p!.who] : names(w.requesters), worker: said.s.id };

  // w1841 (b): its report waits on the bug's reporter or a player (w1778: "waiting on the reporter Reteoteigam to answer in
  // the Discord thread ... FFBox passes the answer on"). Waiting, on them, check-in or not; never sent as [needs you].
  const outsider = mine
    .map((s) => {
      const line = s.lastResult ? stillOpenLine(s.lastResult.trim().slice(-2000), w.id) : undefined;
      const who = line ? outsideWaitOf(line, team) : undefined;
      return who && line && stands(reportAt(s), [], line) ? { s, who, line } : undefined;
    })
    .find((x) => !!x);
  if (outsider && !(coming && coming.a.kind === 'job')) return outsideLive(outsider.s.id, outsider.who, outsider.line);

  // w2870: its report waits on the orchestrator for a step only an orchestrator can take: Waiting, on the requester's
  // orchestrator (a check-in does not move it), until the worker reports again or the requester adds a note.
  const orchAsk = mine
    .map((s) => ({ s, line: s.lastResult ? stillOpenLine(s.lastResult.trim().slice(-2000), w.id) : undefined }))
    .find((x) => !!x.line && orchestratorAskIn(x.line) && stands(reportAt(x.s), names(w.requesters), x.line));
  if (orchAsk && !(coming && coming.a.kind === 'job')) return orchestratorLive(w, orchAsk.s.id, orchAsk.line!);

  // w1841 (a): a worker an urgent release's build paused (w1475 and w1768 for w1836 on BEAST) is Blocked on that build. One
  // asked to pause mid-turn is told to carry on when it is done (server/buildPlans.ts done); one paused between turns comes
  // back by its own check-in or held message, which the build holds until then. One with nothing to bring it back is left
  // to the lines below.
  const paused = mine
    .map((s) => ({ s, h: f.buildHold?.(s.id) }))
    .find((x) => x.h && (x.h.told || x.s.id === coming?.s.id || !!(f.queuedSend?.(x.s.id) ?? x.s.queuedSend)));
  if (paused) {
    const h = paused.h!;
    return { state: 'blocked', why: `${paused.s.id} paused for ${h.what} on ${h.machine}; ${h.told ? 'FF Factory tells it to carry on when the build is done' : 'what brings it back waits for the build'}`, waitsOn: [`the build on ${h.machine} (${h.what})`] };
  }

  // w1949: between turns while its own ticket or Unity slot waits in its machine's queue (a run it left going), or, for work
  // that needs an editor, while its sandbox editor's start waits there and a check-in brings it back: Blocked on that queue.
  const comesBack = (s: SessionInfo) => {
    const a = agentState(s, undefined, f.now);
    return (a.state === 'between_turns' && a.kind !== 'queued') || !!a.resumes?.startsWith('check-in');
  };
  // w2410: a stopped worker's own wait counts only while it holds its sandbox and something brings it back: one stopped with
  // nothing ahead, or with its sandbox released, uses no ticket granted now (its waiting tickets are parked, w1984), so the
  // request shows its real block (BEAST, 2026-10-27: w2367 showed d2d9c644's ticket t00002471 for hours, not w2402).
  const usesItsQueue = (s: SessionInfo) => {
    const a = agentState(s, undefined, f.now);
    return a.state !== 'stopped' || (!!a.resumes && !a.released);
  };
  const inQueue = mine.filter(usesItsQueue).map((s) => ({ s, q: queueWaitOf(s, f, needsOf(w) === 'game' && comesBack(s)) })).find((x) => x.q);
  if (inQueue) return queueLive(inQueue.s, inQueue.q!);

  // w1841 (a): its report waits on a machine's bench lock, which a timed run holds now: Blocked on that lock. Its check-in
  // brings it back, or FF Factory tells it when the lock is free (Agents.resumeBenchWaits).
  const benched = benchedOf(mine, (s) => (s.lastResult ? stillOpenLine(s.lastResult.trim().slice(-2000), w.id) : undefined), f);
  if (benched && !(coming && coming.a.kind === 'job')) return benched;

  // Blocked on its gates (w754): a request that waits on other requests or pull requests is Blocked, whatever check-ins its
  // worker left behind (w750 showed "Working" for an hour while its worker polled gh every 20 minutes). Nothing a worker
  // polls moves a gate. A job it runs meanwhile (CI, a build) is still work.
  if (w.status === 'blocked' && gates.length && !(coming && coming.a.kind === 'job')) return withHandUp(blockedLive(w, gates, f.now, '', f.unread), handUp);

  // w6768: its worker's own check-in came due and nothing could deliver it (the worker gone, or its computer away past the
  // grace): Stalled with that reason, not Sleeping, "stopped until its check-in" or "Merged, follow-up pending", until a
  // worker on it takes a turn again. Another worker on it that comes back by itself (its own check-in, a job) wins (w6771 B1).
  if (lostStands(w, workers) && !(coming && coming.s.id !== w.lostCheckIn.worker)) return withMachines({ state: 'stalled', why: `${lostLine(w.lostCheckIn)}: nothing resumes it (w6768)` }, workers);

  // w1863: a leg waiting for its computer is Queued, also while the request's own worker is between turns elsewhere.
  if (leg) return leg;

  if (coming) {
    const asleep = sleepingOf(mine, f, sharedWith);
    if (asleep) return asleep;
  }
  if (coming) return withMachines({ state: 'working', why: `${coming.a.state === 'stopped' ? `${coming.s.id} stopped until its ${coming.a.resumes}` : `${coming.s.id} between turns: ${coming.a.waitsOn}`}${sharedWith([coming.s])}` }, [coming.s]);

  const decide = serving.find((s) => !spent(s) && asksAPerson(s.lastResult) && stands(reportAt(s), names(w.requesters), (s.lastResult ?? '').trim().slice(-600)));
  if (decide) {
    const line = askingLine(decide.lastResult);
    return { state: 'waiting', why: `${decide.id} stopped asking for a decision${line ? `: "${line}"` : ''}`, waitsOn: names(w.requesters), worker: decide.id };
  }

  // A message to one of its workers waits in the send queue: for a free slot (Queued) or for its machine (Blocked).
  // w11621: not one marked "do not resume": its kept messages hold nothing up.
  const held = serving.filter((s) => !s.noResume).map((s) => ({ s, why: f.queuedSend?.(s.id) ?? s.queuedSend, on: s.queuedOn })).find((x) => x.why);
  if (held?.on === 'machine') return { state: 'blocked', why: `a message to ${held.s.id} waits for its machine (${held.why})`, waitsOn: [/\bexclusive bench ticket \(.*\)/s.exec(held.why ?? '')?.[0] ?? held.s.machineId ?? 'its machine'] };
  // w11735: held by its person's accounts, not by a slot: the row says so, as the agent's own label does (agentState.ts).
  if (held?.on === 'pool') return { state: 'blocked', why: `a message to ${held.s.id} waits for an account its person's setting allows (${held.why})`, waitsOn: ["an account its person's setting allows"] };
  // w1094: a worker resumed after its sandbox went to other work waits for a sandbox on its machine: Queued, named so.
  if (held) {
    const why = `a message to ${held.s.id} waits for a ${/^(no sandbox on|being placed again|its branch )/.test(held.why ?? '') ? 'sandbox on its machine' : 'free agent slot'} (${held.why})`;
    // w2046: a resume waiting for room on its full computer moves to one with room (Agents.roomMove); one that says it stays on
    // purpose, or that no other computer can take it, is right to wait. Any other such wait beside room elsewhere is WRONG.
    // w4738: one released while it waited waits a while for its own computer first (resumeMove.ts HOME_MARK), right too.
    if (/\((?:w2046|w4738|w5942)\)/.test(held.why ?? '') || /^being placed again/.test(held.why ?? '')) return { state: 'queued', why };
    const { kind, fits } = roomFor(w, f, undefined);
    const age = (id: string) => (f.roomSince ? f.now - (f.roomSince[`${kind}:${id}`] ?? f.now) : Infinity);
    const elsewhere = fits.filter((id) => id.toLowerCase() !== held.s.machineId?.toLowerCase() && age(id) >= ROOM_STAND_MS);
    return elsewhere.length ? { state: 'queued', why: `${why}, but ${elsewhere.join(', ')} ${elsewhere.length > 1 ? 'have' : 'has'} ${kind === 'agent' ? 'an agent slot' : 'room'}: it should move there (w2046)`, roomOn: elsewhere } : { state: 'queued', why };
  }

  // w11625: its gate cleared and the resume has not reached its worker (its computer was updating, or its link dropped with the
  // message on it): the sweep sends it again by itself. Past RESUME_LATE_MS, or once the sweep gave up, it is Stalled below.
  const late = serving.filter((s) => !s.noResume).map((s) => ({ s, r: resumeComing(w, s, f.now) })).find((x) => x.r);
  if (late) {
    const on = late.s.machineId ?? 'its computer';
    const why = (late.s.machineId && f.notNow?.(late.s.machineId)) ?? `the message has not reached it on ${on}`;
    return { state: 'blocked', why: `its wait cleared ${ago(late.r!.first ?? late.r!.at, f.now)} and ${late.s.id} is being resumed, but ${why}: FF Factory sends it again by itself (w11625)`, waitsOn: [on] };
  }

  // Blocked on a thing (w643): the blocker it records.
  if (w.status === 'blocked' && gates.length) return blockedLive(w, gates, f.now, '', f.unread);

  // Not decided yet: the dispatcher has it (its [work request] went out when it was filed or reopened). w2217: past the bound
  // it was offered again (Orchestrators.undecidedBound); still undecided UNDECIDED_STALL_MS after that, it is Stalled.
  if (w.status === 'new') {
    const u = w.undecided;
    const again = Date.parse(u?.reofferedAt ?? '');
    if (u && again && f.now - again >= UNDECIDED_STALL_MS) {
      const mins = Math.round((f.now - (Date.parse(u.since) || again)) / 60_000);
      return { state: 'stalled', why: `undecided for ${mins} min: ${f.dispatcherLimited ? `${f.dispatcherLimited} (w5921), so nothing decides it before then` : `its [work request] went to the dispatcher when it was filed and again ${ago(u.lastOfferAt ?? u.reofferedAt, f.now)}${(u.offers ?? 1) > 1 ? ` (${u.offers} times)` : ''}, and it has not decided it`}` };
    }
    // w5921: a dispatcher whose every turn ends on the usage limit decides nothing: say so, past the bound as Stalled.
    if (f.dispatcherLimited) {
      const since = Date.parse(u?.since ?? w.updatedAt) || f.now;
      const mins = Math.round((f.now - since) / 60_000);
      // w9482: a usage limit is a thing it waits on (Blocked), not work going on.
      return since && f.now - since >= UNDECIDED_BOUND_MS
        ? { state: 'stalled', why: `undecided for ${mins} min: ${f.dispatcherLimited} (w5921), so nothing decides it before then` }
        : { state: 'blocked', why: `undecided for ${mins} min: ${f.dispatcherLimited} (w5921), so nothing decides it before then`, waitsOn: ["the dispatcher's usage limit"] };
    }
    return undecidedLive(w, f);
  }

  // Queued: capacity only. With a computer that could take it free, that is wrong, and says so (w643).
  if (w.status === 'queued') {
    // Work pinned to computers that are all offline or paused waits for one of them: Blocked on it, not Queued for capacity.
    const pinAway = pinnedAway(w, f);
    if (pinAway) return { state: 'blocked', why: `${pinAway.join('; ')}: it is pinned there (${w.machinePin!.why}) and starts by itself when one is back`, waitsOn: pinAway };
    // w4468: a pair run no computers could take together is Stalled with why, not Queued for hours (w4441, w4334).
    const stuck = w.pair && !w.pair.started ? f.pairStuck?.(w) : undefined;
    if (stuck) return { state: 'stalled', why: `queued, but ${stuck}. It returns to Queued by itself when a hold lifts or a computer comes back; a person's note that widens where it may run is decide_work pair_allow (its avoid list) or pair_split (a Mac may host)` };
    return queuedLive(w, f, queuedNeeds(w), 'queued');
  }

  // Paused (w915): its worker wrote `<id>: paused: …`, set it aside for the request it is on first. Not Stalled: someone
  // decided to wait, and said on what.
  const pausing = workers.find((s) => holds(s.id).paused.has(w.id) && s.status !== 'stopped' && s.status !== 'error');
  if (pausing) {
    const first = holds(pausing.id).paused.get(w.id);
    return { state: 'paused', why: `worker ${pausing.id} on ${first || 'other work'} first` };
  }

  // w10691: its worker waits on the CI of a pull request it shares with another request, and recorded the wait only there
  // (w10385 beside w10547 on ffu#3196 on 2026-12-23): the wait's end wakes the worker for both, so both are Blocked on it.
  const shared = sharedCiGates(w, workers, f.ledger?.near(workers.map((s) => s.id)) ?? f.items);
  if (shared) return blockedLive(w, shared.gates, f.now, ` (recorded on ${shared.id}, the same worker's and pull request's)`, f.unread);

  // The cleanup stalled it: its own reason, which says more than anything derived here (w418: kept as it is).
  // w10691: not while its worker's wait on another of its requests is open (used below, after a wait on a person).
  const elsewhere = waitElsewhere(w, f.ledger?.near(w.sessionIds) ?? f.items, (id) => !!f.session(id), f.ledger?.get);
  if (w.stalled && !elsewhere) return { state: 'stalled', why: `${w.stalled.kind}: ${w.stalled.reason}` };

  // w1841: what each of its workers last said about it, also one that went on to other work since (its last report on it in
  // the log). (c) A wait on a person stands whichever worker said it (w1782: item 3 waited on Ben's pick through ac694f80
  // while 8ef702f6 was idle); (b) one on the reporter or a player; (e) one on another request's worker (w1818 needs w1761's
  // stills) is Blocked on that request; (a) one on a bench lock that a timed run holds.
  const lines = workers
    .filter((s) => !w.done?.[s.id])
    .map((s) => ({ s, l: lastOpenLine(w, s, f.now) }))
    .filter((x): x is { s: SessionInfo; l: OpenLine } => !!x.l);
  const atOf = (x: (typeof lines)[number]) => x.l.at ?? reportAt(x.s);
  // The reports of the workers that hold it were weighed above (`said`, `outsider`, with w1812's shared questions).
  const weighed = (x: (typeof lines)[number]) => !x.l.logged && mine.includes(x.s);
  for (const x of lines.filter((y) => !weighed(y))) {
    const p = personWaitIn(x.l.line, w.id, people);
    if (p && !outsideWaitOf(p.line, team) && stands(atOf(x), p.who ? [p.who] : names(w.requesters), p.line, [], undefined, waiting(x.s))) {
      return { state: 'waiting', why: `${x.s.id}'s ${x.l.logged ? 'last report on it' : 'report'} says a person must act: "${p.line.slice(0, 160)}"`, waitsOn: p.who ? [p.who] : names(w.requesters), worker: x.s.id };
    }
  }
  for (const x of lines.filter((y) => !weighed(y))) {
    const who = outsideWaitOf(x.l.line, team);
    if (who && stands(atOf(x), [], x.l.line)) return outsideLive(x.s.id, who, x.l.line);
  }
  for (const x of lines) {
    const id = requestWaitOf(x.l.line, w.id);
    const named = id ? (f.ledger ? f.ledger.get(id) : f.items.find((o) => o.id.toLowerCase() === id && live(o))) : undefined;
    const other = named && live(named) ? named : undefined;
    if (other && stands(atOf(x), [], x.l.line)) {
      return { state: 'blocked', why: `${x.s.id} waits on ${other.id}: "${x.l.line.slice(0, 160)}" (blocked_on with requests or reports resumes it by itself)`, waitsOn: [other.id] };
    }
  }
  const benchedLate = benchedOf(lines.map((x) => x.s), (s) => lines.find((x) => x.s === s)?.l.line, f);
  if (benchedLate) return benchedLate;
  // w2870: a wait on the orchestrator's step, said in its log, wins over "Merged, follow-up pending" (w2833 read so for 2.5 h).
  const orchLate = lines.find((x) => !weighed(x) && orchestratorAskIn(x.l.line) && stands(atOf(x), names(w.requesters), x.l.line));
  if (orchLate) return orchestratorLive(w, orchLate.s.id, orchLate.l.line);

  // w10691: its worker waits on another of its requests, whose gate's end resumes it for this one too.
  if (elsewhere) return blockedLive(elsewhere, gatesOf(elsewhere), f.now, ` (recorded on ${elsewhere.id}, which the same worker holds and which resumes it)`, f.unread);

  // Merged, follow-up pending: its pull requests merged, none is open, and the request is still open.
  const prs = w.prs ?? [];
  if (prs.some((p) => p.state === 'merged') && !prs.some((p) => p.state === 'open')) {
    const left = followUpReason(w);
    // w10691: a step is left and nothing will run it: every worker of it is stopped or gone, and no check-in, wait or answer
    // (all read above) brings one back. It read "Merged, follow-up pending" for hours (w10476), which no sweep looks at.
    const over = w.sessionIds.length > 0 && workers.every((s) => s.status === 'stopped' || s.status === 'error');
    const last = Math.max(0, ...prs.map((p) => Date.parse(p.at ?? '') || 0), ...workers.map((s) => Date.parse(s.lastActivityAt) || 0));
    if (over && f.now - last >= FOLLOWUP_STALL_MS) {
      const who = workers.length ? `its worker ${workers.map((s) => s.id).join(', ')} stopped` : 'its workers are gone';
      return { state: 'stalled', why: `merged, but its follow-up is not done and nothing runs it: ${who}, with no check-in or wait to bring it back (w10691); left: ${left ?? 'the cleanup has not said yet'}` };
    }
    return { state: 'followup', why: left ?? 'merged; the cleanup has not said yet what is left' };
  }

  // Stalled: nothing works on it and nothing waits on a person.
  const open = prs.find((p) => p.state === 'open');
  const pr = open ? `; PR #${open.number} is open` : '';
  if (open && !mine.length) return { state: 'stalled', why: `PR #${open.number} is open and no worker is on it${others.length ? ` (its worker ${others[0].id} moved on${movedTo(others[0]) ? ` to ${movedTo(others[0])}` : ''})` : ''}` };
  if (!workers.length && !w.sessionIds.length) return { state: 'stalled', why: 'no worker was ever started for it' };
  if (!mine.length && others.length) {
    const s = others[0];
    const now = movedTo(s);
    return { state: 'stalled', why: `its worker ${s.id} moved on${now ? ` to ${now}` : ''}` };
  }
  if (!workers.length) return { state: 'stalled', why: 'its workers are gone' };
  // w1841 (d): its worker says it waits on the orchestrator (w1685: "waiting on the orchestrator to run the two-machine
  // check"): Stalled, as nothing moves it, and the line says what to tell it.
  const orch = lines.find((x) => orchestratorWaitIn(x.l.line));
  if (orch) {
    const own = ownWorkWait(orch.l.line);
    // w2625: a wait for its agent host or tools to restart is no one's: any message starts its next turn on new code.
    const restart = !own && restartWait(orch.l.line);
    return { state: 'stalled', why: `${orch.s.id} says it waits on the orchestrator: "${orch.l.line.slice(0, 160)}"${own ? '; that is its own work (pair and two-machine checks, builds, its CI): tell it to run it' : restart ? "; nobody restarts a worker's agent host by hand (w2625): any message to it starts its next turn on its machine's code and tools" : ''}` };
  }
  const last = [...mine].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
  return { state: 'stalled', why: `${last.id} ${last.status === 'error' ? 'failed' : last.status === 'idle' ? 'finished its turn' : 'stopped'} ${ago(last.lastActivityAt, f.now)}${pr}, nothing waits on a person` };
}

/**
 * w3843: what holdsOf reads, indexed once: each session's requests (those naming it in sessionIds), in ledger order, and
 * every request by id. holdsOf(sid, of.get(sid) ?? [], byId) is holdsOf(sid, items): it reads no other request.
 */
export function holdsIndex(items: readonly WorkItem[]): { of: Map<string, WorkItem[]>; byId: Map<string, WorkItem> } {
  const of = new Map<string, WorkItem[]>();
  const byId = new Map<string, WorkItem>();
  for (const w of items) {
    byId.set(w.id, w);
    for (const sid of new Set(w.sessionIds)) (of.get(sid) ?? of.set(sid, []).get(sid)!).push(w);
  }
  return { of, byId };
}

/** w11141: a ledger's requests by worker and by id, from its holdsIndex. */
export interface LedgerLookup {
  /** The requests that list one of these workers, each once, in ledger order. */
  near: (sessionIds: readonly string[]) => readonly WorkItem[];
  /** The request of this id, in any case. */
  get: (id: string) => WorkItem | undefined;
}

/**
 * w11141: each open request's live state looked for its workers' other requests in the whole ledger, up to four times, so the
 * waiting counts held the portal for 1 to 2 s (2026-12-24). A request that is no worker's of these can be none of the answers.
 */
export function ledgerLookup(items: readonly WorkItem[], of: ReadonlyMap<string, readonly WorkItem[]>): LedgerLookup {
  let at: Map<WorkItem, number> | undefined;
  let byId: Map<string, WorkItem> | undefined;
  return {
    near: (sessionIds) => {
      const lists = [...new Set(sessionIds)].flatMap((id) => { const l = of.get(id); return l ? [l] : []; });
      if (lists.length < 2) return lists[0] ?? [];
      const order = (at ??= new Map(items.map((w, i) => [w, i])));
      return [...new Set(lists.flat())].sort((a, b) => order.get(a)! - order.get(b)!);
    },
    get: (id) => (byId ??= new Map(items.map((w) => [w.id.toLowerCase(), w]))).get(id.toLowerCase()),
  };
}

/** Every open (or stalled) request's live state, by id; or only those of `of` (w10866), each as in the whole answer. */
export function workLiveAll(items: readonly WorkItem[], f: Omit<WorkLiveFacts, 'items'>, of: readonly WorkItem[] = items): Map<string, WorkLive> {
  const facts: WorkLiveFacts = { ...f, items };
  if (f.readRoom) roomWhenAsked(facts, f.readRoom, items);
  else facts.shares = roomShares(items, facts);
  const cache = new Map<string, Holds>();
  // w3843: each worker's requests read once, not every request for every worker (1-5 s portal blocks under workLive, 2026-11-09).
  const index = holdsIndex(items);
  facts.ledger = ledgerLookup(items, index.of);
  const holds = (sid: string) => {
    let h = cache.get(sid);
    if (!h) cache.set(sid, (h = holdsOf(sid, index.of.get(sid) ?? [], index.byId)));
    return h;
  };
  const out = new Map<string, WorkLive>();
  for (const w of of) {
    const l = workLive(w, facts, holds);
    if (l) out.set(w.id, l);
  }
  return out;
}

/** "3 working, 2 waiting on input, 1 blocked": the counts, in WORK_LIVE_STATES order, zeros left out. */
export function liveCounts(states: Iterable<WorkLive>): Record<WorkLiveState, number> {
  const n = Object.fromEntries(WORK_LIVE_STATES.map((s) => [s, 0])) as Record<WorkLiveState, number>;
  for (const l of states) n[l.state]++;
  return n;
}

/**
 * The ledger at a glance (w1089, lothsahn: "the dispatcher queued show 8 on the right side pane, but the left side pane says
 * 34 active 6 queued"): the counts of every live state, in the order a person scans them, zeros left out, as
 * [count, label] pairs. The sidebar row and the Dispatcher page both call this on the one workLiveAll map, so their counts
 * cannot differ: before, the row counted each request's stored status, so a request whose worker's message waits for a free
 * agent slot (stored active) counted active there and Queued on the page.
 */
export const GLANCE_ORDER: readonly WorkLiveState[] = ['waiting', 'working', 'sleeping', 'queued', 'blocked', 'stalled', 'followup', 'paused'];
const GLANCE_WORD: Record<WorkLiveState, string> = { waiting: 'waiting', working: 'working', sleeping: 'sleeping', queued: 'queued', blocked: 'blocked', stalled: 'stalled', followup: 'to follow up', paused: 'paused' };
export function ledgerGlance(states: Iterable<WorkLive>): [number, string][] {
  const n = liveCounts(states);
  return GLANCE_ORDER.filter((s) => n[s]).map((s) => [n[s], GLANCE_WORD[s]] as [number, string]);
}
