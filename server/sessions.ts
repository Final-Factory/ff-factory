import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { query, type Options, type PermissionResult, type Query, type SDKMessage, type SDKUserMessage, type SpawnedProcess, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { Config } from './config.ts';
import type { Store } from './store.ts';
import type { CompactionTrigger, DeliveredAttachment, EffortLevel, ImageInput, ImageRef, NoResume, OrchestratorRole, PendingPermission, PermissionMode, Requester, SessionInfo, SessionKind } from '../shared/types.ts';
import { attachmentBlock } from '../shared/attachments.ts';
import { noResumeText } from '../shared/noResume.ts';
import { formatDisplayDigest, MAX_DISPLAY_DIGEST } from '../shared/displayOnly.ts';
import { formatHeldNotices, type HeldNotice } from '../shared/heldNotices.ts';
import { JOINED_MARK, RELAYED_MARK } from '../shared/conditional.ts';
import { emit } from './store.ts';
import { accountKeyOf } from './usage.ts';
import type { HandOffStart } from './moveStart.ts';
import { senderOf, type SessionSnapshot, type Unanswered } from './restart.ts';
import { checkObject, readJsonDurable } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';
import { dryRun, dryRunStartRefusal } from './dryRun.ts';
import { selfAnswer, type SelfAnswer } from './selfAnswer.ts';
import type { PoolHold } from './vault.ts';
import { MESSAGE_WHILE_WAITING, SHELL_TOOLS, TURN_ENDED_WHILE_WAITING, commandOf, insistedReason, noRouteReason, nudgeKey, nudgeMessage, nudges, routeKey } from './bashNudge.ts';
import { isRealModelId } from '../shared/models.ts';
import { ContextMeter, IMAGE_CHARS, MIN_BASE, carriedTotals, type Cumulative, type MeterState, type TurnUsage } from '../shared/spend.ts';
import type { MeterStates } from './meterStates.ts';
import { TranscriptHasher, checkSeal, pidGone, rehashFrom, type SealCheck, type SealStore, type TranscriptSeal } from './transcriptSeal.ts';
import { TRIM_FROM_BYTES, WHOLE_DAYS, trimTranscript } from './transcriptTrim.ts';
import { LEGACY_VAR, bringTranscript } from './claudeHome.ts';
import { cliProjectsDir, CliTranscriptTail, cliTranscriptPath, rebuildMeterAsync } from './cliTranscript.ts';
import { refreshKeptToolsAsync, sdkToolsNow } from './keptTools.ts';
import { tempSizeHook } from './tempSizeHook.ts';
import { capNotesHook } from './workerCapNotes.ts';
import { ffuSlotBuildHook } from './ffuSlotBuildHook.ts';
import { closedTempHook, tmpWriteHook } from './tmpWriteFence.ts';
import { agyQuery, isAgyEnv } from './agyQuery.ts';
import { AGY_CAP_MOVE_WHY } from './agyCap.ts';
import { keptModel } from './workerModel.ts';
import { spawnOffThread, spawnThreadOn } from './spawnThread.ts';

/** A session is mid-turn: working, starting or waiting for a permission answer. Only these count toward the agent limits (w384). */
export const MID_TURN: ReadonlySet<SessionInfo['status']> = new Set(['running', 'starting', 'waiting_permission']);
export const isMidTurn = (i: Pick<SessionInfo, 'status'>) => MID_TURN.has(i.status);

/**
 * The agents that hold up a branch switch of their place (switch_branch), on the portal and on a machine's daemon (w422):
 * mid-turn with a process behind them, other than the caller, which is mid-turn by definition since it is in the tool
 * call. A mid-turn status with no process (left by an agent that stopped or crashed) does not count: those are `stale`,
 * for the portal to clear. 'starting' counts without one: a machine's agent is 'starting' before its daemon reports it.
 */
export function othersMidTurn<T extends { readonly info: SessionInfo; readonly live: boolean }>(handles: Iterable<T | undefined>, callerId?: string) {
  const busy: T[] = [];
  const stale: T[] = [];
  for (const h of handles) {
    if (!h || h.info.id === callerId || !isMidTurn(h.info)) continue;
    (h.live || h.info.status === 'starting' ? busy : stale).push(h);
  }
  return { busy, stale };
}

/** switch_branch's refusal while othersMidTurn found agents: who they are, by title. */
export const midTurnRefusal = (busy: { info: SessionInfo }[], where: string) =>
  `agent(s) ${busy.map((s) => `"${s.info.title}"`).join(', ')} ${busy.length === 1 ? 'is' : 'are'} mid-turn in ${where}; wait for them (or stop them) first`;

/** Who may reach the orchestration worker (w597): its gate in SessionManager.send. */
export type OpsPass = 'orchestrator' | 'wake' | 'resume' | 'timer';
export const OPS_SEND_REFUSED = "the orchestration worker takes messages only from Lothsahn's and Ben's own orchestrators (their ops_worker tool), not from people's chats, the dispatcher, workers, standing agents, the intake, FFBox or /mcp";

/** A send-queue reason that names a machine away (placeAgain's "lothdesktop is offline: …"): Blocked, not Queued (w643). */
const OFFLINE = /\bis offline\b/;

/** A message waiting for a free running slot (w384): delivered in order once one frees. Kept in data/send-queue.json. */
export interface QueuedSend {
  uuid: string;
  id: string;
  text: string;
  from: 'human' | 'orchestrator' | 'system';
  images?: ImageInput[];
  requestedBy?: Requester;
  attachments?: DeliveredAttachment[];
  bypassGate?: boolean;
  /** w5896: a third party's text relayed (SessionHandle.send's relay). */
  relay?: boolean;
  /** w11755: the older messages it stands for (SessionHandle.standIn). */
  standsFor?: string[];
  at: string;
  why: string;
  /**
   * What holds it (w643): `capacity`, no free agent slot or sandbox (Queued), or `machine`, its machine offline or its
   * daemon outdated, the host guard (Blocked on that machine). Absent on messages queued before: capacity.
   */
  on?: 'capacity' | 'machine' | 'pool';
  /** The last error a delivery attempt threw (w496): it stays queued and is tried again, up to QUEUE_HOLD_MS. */
  lastError?: string;
  /**
   * The request whose gates' clearing this message resumes, and the resume's note (w1128): it is not delivered once that
   * request is blocked again or closed (SessionManager.staleResume).
   */
  resumeOf?: { work: string; note: string };
  /** When its machine's daemon refused it at an agent cap (w3597, requeueRefused): held until a turn ends or CAP_REFUSED_HOLD_MS. */
  capRefusedAt?: string;
  /** w11604: when its machine's daemon last refused it; kept when a turn's end clears capRefusedAt, since that turn may be on another computer. */
  refusedAt?: string;
  /** It waits for its worker's process to restart on another person's Claude tokens (w1076, SessionManager.accountMove). */
  account?: boolean;
  /** It waits for its orchestrator's automatic compaction to finish (w1749, SessionManager.compactHold). */
  compaction?: boolean;
  /**
   * Parked on its worker's Claude pool (w2231): the pool held its start and its requests were blocked on that pool's usage
   * limit (SessionManager.poolBlock), so it neither claims a sandbox nor counts as queued (queued()) until the block clears.
   */
  parked?: boolean;
  /** With `parked` (w11709): the account that held its start, for a request linked to the worker while it is parked. */
  hold?: PoolHold;
  /**
   * w8685: a parked message whose usage gate FF Factory released without starting its worker (Orchestrators.poolChanged, the
   * quiet pass at a start): it stays parked after the gate is gone, and goes with the worker's next message (unpark).
   */
  keep?: boolean;
}

/** How long a worker stopped to restart on another account may take to go before it is told to stop again (w1076). */
const MOVE_RESTOP_MS = 60_000;

/**
 * How long a queued message that cannot be delivered yet (its machine's daemon outdated or offline, the host guard) is
 * tried again before it is given up, with an error in its transcript (w496).
 */
export const QUEUE_HOLD_MS = 24 * 3_600_000;

/**
 * How long a message held only by its worker's Claude pool (`on: 'pool'`, w1129) is kept: a weekly limit resets within 7
 * days, so it is waited out (the usage blocker's own limit, shared/blockers.ts), not given up after QUEUE_HOLD_MS.
 */
export const POOL_HOLD_MS = 8 * 24 * 3_600_000;

/**
 * How long a message its machine's daemon refused at an agent cap (w3597) waits before it is tried again, unless a turn ends
 * first: the portal counted a free slot the daemon did not have (resumes sent in one pass), so its own count is not enough.
 */
export const CAP_REFUSED_HOLD_MS = 60_000;

/**
 * Whether a start was refused because the worker's person's Claude pool is held (w1129: PoolHeldError from machineRunEnv,
 * every token over its caps or used up until a reset), not because it has no token at all, which no waiting cures.
 */
export const poolHeld = (e: unknown) => (e as Error)?.name === 'PoolHeldError' && !!(e as { waits?: boolean }).waits;


/** The prompt stream for one query(): messages pushed here become user turns, in order. */
const imageBlock = (i: ImageInput) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mediaType as 'image/png', data: i.data } });

class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  /** w11755: goes ahead of the first message the process takes, in that message: taken late, since those waiting may still change order. */
  private lead?: HandOffStart;
  private waiter?: (r: IteratorResult<SDKUserMessage>) => void;
  private closed = false;

  push(text: string, uuid: string, images: ImageInput[] = []) {
    const content: SDKUserMessage['message']['content'] = images.length
      ? [
          ...images.map(imageBlock),
          ...(text ? [{ type: 'text' as const, text }] : []),
        ]
      : text;
    this.pushMessage({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: uuid as SDKUserMessage['uuid'] });
  }

  leadWith(lead: HandOffStart) {
    this.lead = lead;
  }

  private led(m: SDKUserMessage): SDKUserMessage {
    const lead = this.lead;
    if (!lead) return m;
    this.lead = undefined;
    const c = m.message.content;
    const content = [{ type: 'text' as const, text: lead.text }, ...lead.images.map(imageBlock), ...(typeof c === 'string' ? [{ type: 'text' as const, text: c }] : c)];
    return { ...m, message: { ...m.message, content } };
  }

  /** A message built already (one take() handed back, w5931). */
  pushMessage(msg: SDKUserMessage) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w({ value: this.led(msg), done: false });
    } else this.items.push(msg);
  }

  /**
   * w9025: a text message ahead of every message still waiting here (the process has not read them). A query that reads one
   * message per turn (agy, server/agyQuery.ts) answers it next, before the burst already in its input.
   */
  pushFirst(text: string, uuid: string) {
    const msg: SDKUserMessage = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid: uuid as SDKUserMessage['uuid'] };
    if (this.waiter) this.pushMessage(msg);
    else this.items.unshift(msg);
  }

  /** w5563: puts `note` ahead of the first message waiting (a text block first when it carries images); none waiting: false. */
  prefix(note: string): boolean {
    const m = this.items[0];
    if (!m) return false;
    const c = m.message.content;
    m.message.content = typeof c === 'string' ? `${note}\n\n${c}` : [{ type: 'text' as const, text: note }, ...c];
    return true;
  }

  /** w5931: the messages still waiting here (the process has not read them) that `pred` picks, taken out in their order. */
  take(pred: (m: SDKUserMessage) => boolean): SDKUserMessage[] {
    const out = this.items.filter(pred);
    this.items = this.items.filter((m) => !out.includes(m));
    return out;
  }

  /** w11856: uuids of messages still sitting in this queue (not yet popped by the runtime). */
  queuedUuids(): Set<string> {
    return new Set(this.items.flatMap((m) => (m.uuid ? [m.uuid] : [])));
  }

  close() {
    this.closed = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: this.led(item), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiter = resolve));
      },
    };
  }
}

/** The Agent SDK's query(). The E2E server (e2e/server.ts) swaps in a scripted fake agent. */
let runQuery: typeof query = query;
/** w8912: the query() a session on agy runs (server/agyQuery.ts); tests swap it with setAgyQueryForTesting. */
let runAgy: typeof query = agyQuery() as unknown as typeof query;
export function setAgyQueryForTesting(q: typeof query | undefined) {
  runAgy = q ?? (agyQuery() as unknown as typeof query);
}
export function setQueryForTesting(q: typeof query) {
  runQuery = q;
}

/**
 * w11193: how long a turn left open for a message its agent has not read yet waits for the agent to take it up, before it
 * ends as any other (AgentSession.keepUnread).
 */
const UNREAD_WAIT_MS = 30_000;
let unreadWaitMs = UNREAD_WAIT_MS;
export function setUnreadWaitForTesting(ms: number = UNREAD_WAIT_MS) {
  unreadWaitMs = ms;
}

/** How long a launch waited for its turn to run, and how many launches were waiting or running when it was asked for (w5931). */
export interface LaunchWait {
  waitedMs: number;
  ahead: number;
}

interface LaunchJob {
  queuedAt: number;
  ahead: number;
  /** A person's message waits on this launch: it goes first, and may run beside a launch of the harness's own (w5931). */
  urgent: () => boolean;
  run: (w: LaunchWait) => Promise<void>;
}

/**
 * w3855: the resumed processes waiting to launch, each after the event loop has run (launchResumed). One launch of the
 * harness's own runs at a time, and beside it one for a session a person's message waits on (w5931): on 2026-11-26, after the
 * 05:35Z deploy, lothsahn's orchestrator waited about 47 s behind the dispatcher's launch (its 1.48 GB transcript checked
 * and re-hashed) before its own began, and he waited 155 s for an answer. Waiting launches go a person's first, else oldest
 * first; who is urgent is asked when a lane frees, so a person's message sent while a launch waits moves it up.
 */
const launchWaiting: LaunchJob[] = [];
const launchLanes: { person?: LaunchJob; routine?: LaunchJob } = {};
const launchSettled: (() => void)[] = [];
let launchPumpSoon = false;

export function launchTurn<T>(fn: (w: LaunchWait) => Promise<T>, urgent: () => boolean = () => false): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // w11567: bound, since a waiting launch is started by whoever pumps, and that may be another project's work.
    const ahead = launchWaiting.length + (launchLanes.person ? 1 : 0) + (launchLanes.routine ? 1 : 0);
    launchWaiting.push({ queuedAt: Date.now(), ahead, urgent, run: AsyncResource.bind((w: LaunchWait) => fn(w).then(resolve, reject)) });
    pumpLaunches();
  });
}

/** Start what may launch now, after the event loop has run (w3855); a session a person just wrote to calls it too (w5931). */
export function pumpLaunches() {
  if (launchPumpSoon) return;
  launchPumpSoon = true;
  setImmediate(() => {
    launchPumpSoon = false;
    for (const lane of ['person', 'routine'] as const) {
      if (launchLanes[lane] || !launchWaiting.length) continue;
      const job = launchWaiting.find((j) => j.urgent()) ?? (lane === 'routine' ? launchWaiting[0] : undefined);
      if (!job) continue;
      launchWaiting.splice(launchWaiting.indexOf(job), 1);
      launchLanes[lane] = job;
      void job.run({ waitedMs: Date.now() - job.queuedAt, ahead: job.ahead }).finally(() => {
        launchLanes[lane] = undefined;
        pumpLaunches();
      });
    }
    if (!launchWaiting.length && !launchLanes.person && !launchLanes.routine) for (const r of launchSettled.splice(0)) r();
  });
}

/** All resumed processes asked for so far have launched (or were given up): for tests and the restart-lag bench. */
export function launchesSettled(): Promise<void> {
  if (!launchWaiting.length && !launchLanes.person && !launchLanes.routine) return Promise.resolve();
  return new Promise((r) => launchSettled.push(r));
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
/** w11540: the size from which a transcript is cut before a resume; a test lowers it. */
export const trimFrom = { bytes: TRIM_FROM_BYTES };

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

/**
 * w5888: the resumed processes that have not answered yet (their first streamed token or message other than `system`, or their
 * end). After a portal restart the coordinators' first turns waited 2-5 min (2026-11-26, measured: the dispatcher's transcript
 * seal checked 51 s after its launch was asked, its tool refresh 74 s later, its first step about 70 s after that), while the
 * boot's own chores (the Claude Code transcripts' full scrub, the search index) held the VM's two vCPUs. What can wait waits for
 * resumesAnswered().
 */
const unanswered = new Set<object>();
let answeredWaiters: (() => void)[] = [];
function resumeAnswered(k: object) {
  if (!unanswered.delete(k) || unanswered.size > 0) return;
  const w = answeredWaiters;
  answeredWaiters = [];
  for (const f of w) f();
}

/** How many resumed processes have not answered yet (w5888). */
export function resumesUnanswered(): number {
  return unanswered.size;
}

/**
 * Resolves once no resumed process is still waiting for its first answer (true), or after `maxMs` (false): what a start
 * may put off (w5888) runs after the people's coordinators are back, never more than `maxMs` late.
 */
export function resumesAnswered(maxMs: number): Promise<boolean> {
  if (unanswered.size === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      answeredWaiters = answeredWaiters.filter((f) => f !== done);
      resolve(false);
    }, maxMs);
    t.unref?.();
    const done = () => {
      clearTimeout(t);
      resolve(true);
    };
    answeredWaiters.push(done);
  });
}

/**
 * The Query of a process launched a moment later (w3855): iterating it and its control calls (interrupt, setModel,
 * setPermissionMode, getContextUsage) wait for the launch and go to the real one. A launch given up (`undefined`: the session was
 * stopped first) ends at once and its calls do nothing; a launch that failed throws from the first read, as a failed start does.
 */
function lazyQuery(launched: Promise<Query | undefined>): Query {
  const iter = {
    next: async (...a: [] | [unknown]) => {
      const q = await launched;
      return q ? q.next(...a) : { value: undefined, done: true as const };
    },
    return: async (v: void) => {
      const q = await launched;
      return q ? q.return(v) : { value: v, done: true as const };
    },
    throw: async (e: unknown) => {
      const q = await launched;
      if (q) return q.throw(e);
      throw e;
    },
  };
  const lazy: Query = new Proxy(iter, {
    get(t, p) {
      if (p === Symbol.asyncIterator) return () => lazy;
      if (typeof p === 'string' && p in t) return t[p as keyof typeof t];
      if (p === 'then') return undefined;
      return (...args: unknown[]) => launched.then((q) => (q ? (q as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[p](...args) : undefined));
    },
  }) as unknown as Query;
  return lazy;
}

/** Builds the SDK options for a session each time its process (re)starts. */
export type OptionsFactory = (info: SessionInfo) => Options;

/** Where an AgentSession records itself: the Store here, or the link back to the portal on a machine daemon. */
/** Where a session records itself; `noteActivity` (the portal's Store) marks streamed output as activity. */
export type SessionSink = Pick<Store, 'putSession' | 'append' | 'amend' | 'saveImage'> & {
  noteActivity?: (sessionId: string) => void;
  flush?: () => void;
  /** Saved at once in the background (w2044, Store.flushSoon): a turn opening or ending. */
  flushSoon?: () => void;
  /** Where the context meter's tally of each conversation is kept for its next process (w1484, server/meterStates.ts). */
  meters?: MeterStates;
  /** w5563: each conversation's transcript seal, in a folder workers cannot write (server/transcriptSeal.ts). */
  seals?: SealStore;
};

/**
 * w5563: one process's conversation and the running hash of its transcript (server/transcriptSeal.ts): sealed at each turn's
 * end and once the process has exited. `fresh`: the process starts the conversation, so its whole transcript is its own.
 */
/** w5888: one resumed launch's times (AgentSession.resumeDone). */
interface ResumeClock {
  asked: number;
  marks: [string, number][];
  bytes?: number;
  q?: Query;
  done?: boolean;
}

/** w11567: what checkWritten says; `bytes`: what the file holds, all of it from before. */
export const transcriptUnwrittenNote = (where: string, bytes: number): string =>
  `WARNING: Claude Code is not saving this conversation: after two turns ${bytes ? `nothing was added to ${where}` : `there is no transcript in ${where}`}. It goes on while its process runs, and ${bytes ? 'what was said since is lost' : 'is lost'} when that stops. Its work so far belongs in a pushed branch or a note (w11567).`;

async function fileBytes(file: string): Promise<number | undefined> {
  try {
    return (await fs.promises.stat(file)).size;
  } catch {
    return undefined;
  }
}

interface SealGen {
  sid: string;
  fresh: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  hasher?: TranscriptHasher;
  pid?: number;
}

/** The first message a fresh conversation gets when its old transcript failed its seal (w5563). */
export const SEAL_REFUSED_NOTE = (why: string) =>
  `[FF Factory] This conversation's transcript was changed outside its own process since its last turn (${why}), so it was not resumed: this is a fresh conversation, and you remember nothing of the earlier one. Pick the work up from the request's ledger (read_work), your branch's commits and any notes you left; do not trust what the earlier transcript says now (w5563, docs/transcript-seal.md).`;

/**
 * w9304: what Claude Code says when the conversation a resume names is not in its store (`--resume <id>` with no
 * <id>.jsonl in its project folder): "Claude Code returned an error result: No conversation found with session ID: <id>".
 */
export const LOST_CONVERSATION = /No conversation found with session ID:?\s*([0-9a-z-]+)/i;

/** w9304: a lost conversation is started again at most once an hour per session (its loop guard). */
export const LOST_HEAL_EVERY_MS = 60 * 60_000;

/**
 * w9304: the mark a process whose resume of `id` found no conversation leaves (SessionInfo.conversationLost). It heals
 * (the portal starts it again in a fresh conversation, server/conversationHeal.ts) unless the session healed one less than
 * LOST_HEAL_EVERY_MS before, or this same id already: a config that loses every conversation (a wrong store folder) stops
 * there with the error, for a person, instead of starting fresh conversations forever.
 */
export function lostConversationMark(prev: SessionInfo['conversationLost'], id: string, now = Date.now()): NonNullable<SessionInfo['conversationLost']> {
  const recent = !!prev && (prev.id === id || now - Date.parse(prev.at) < LOST_HEAL_EVERY_MS);
  return { id, at: new Date(now).toISOString(), heal: !recent };
}

/**
 * How long (ms) a session whose process ended by itself keeps its restart marks (turnOpenSince, backgroundTasks).
 * Agent processes can end a moment before the server does (a console close or a process-tree stop reaches
 * them first); if the server is still up after this, the process ended on its own and there is nothing to resume.
 */
export const restartMarks = { graceMs: 60_000 };

/**
 * What the managers need from a session, wherever its process runs: an AgentSession in this process,
 * or a RemoteSession whose process runs on a machine (server/machines.ts).
 */
export interface SessionHandle {
  readonly info: SessionInfo;
  readonly live: boolean;
  /** A start or turn was just sent to its remote daemon and has not been reported back yet (MachineManager.isStarting). */
  readonly starting?: boolean;
  lastFrom: 'human' | 'orchestrator' | 'system';
  /**
   * Who started the current turn (w607): the sender of the message that opened it, or, once the CLI moves on to a
   * message that waited behind it, that message's sender. A message delivered while the turn runs (a [worker update],
   * a [dispatch], a timer) never changes it: it neither demotes a turn a person started nor lends a person's authority
   * to a turn the harness started. Without a turn, the last sender. What decides whether a turn is a person's
   * (docs/orchestrators.md, "Loops, limits and safety").
   */
  readonly turnFrom?: 'human' | 'orchestrator' | 'system';
  /**
   * w5507: a turn its person started (turnFrom 'human') that a message not theirs has joined since (a [worker update], a
   * [dispatch], an FFBox relay, a timer): the model has read text that is not the person's in it, so a gate reserved for
   * their own words takes their words quoted (Orchestrators.ownTurn), or a click, not the turn alone. Sessions without
   * the notion leave it undefined (false).
   */
  readonly turnRelayed?: boolean;
  /** The uuid of the message that opened the current turn, as turnFrom's sender; without a turn, the last message's (w1867: a timer's turn). */
  readonly turnId?: string;
  /**
   * `requestedBy`: the person who wrote it, or for whom the orchestrator or the harness sends it (docs/identity.md).
   * `attachments` (docs/attachments.md): files that come with it, with where this agent's copy is; on a machine, the
   * daemon fetches the copies first and fills that in.
   */
  send(text: string, from?: 'human' | 'orchestrator' | 'system', uuid?: string, images?: ImageInput[], requestedBy?: Requester, attachments?: DeliveredAttachment[], relay?: boolean, joins?: boolean): string;
  interrupt(): Promise<void>;
  /**
   * Interrupt it and say what became of that (w3673): a machine worker's daemon answers whether its agent got the interrupt
   * and stopped. Sessions in this process have none (interrupt() is the whole answer).
   */
  interruptAnswered?(): Promise<string>;
  /**
   * Compact the conversation now (w518, a person's `/compact [focus]`): Claude Code's own /compact, between turns only.
   * Returns what to tell the person; throws why it cannot. Only sessions in this process have it.
   */
  compact?(instructions?: string, by?: Requester, auto?: AutoCompaction): string;
  /** w9038: stop the turn at a tool boundary to compact (SessionHandle.stopToCompact); sessions in this process only. */
  stopToCompact?(why: string, then: (starter: { from: 'human' | 'orchestrator' | 'system'; text: string; uuid?: string; requestedBy?: Requester }) => void): boolean;
  setMode(mode: PermissionMode): Promise<void>;
  /** `onPurpose` false: the server is stopping, not a person or the orchestrator; the restart marks stay. */
  stop(onPurpose?: boolean): void;
  /** w11146: when the portal last stopped it on purpose (epoch ms; 0: never since the portal started); agents on machines only. */
  readonly stoppedAt?: number;
  decide(requestId: string, allow: boolean, message?: string): boolean;
  /** Drop the restart marks once a restart has resumed it, or decided not to. */
  clearRestartMarks?(): void;
  /** w11755: the message about to be sent under `uuid` carries on or repeats these older ones (uuids): its answer is theirs. */
  standIn?(uuid: string, of: string[]): void;
  /** Called when the session is removed for good. */
  dispose?(by?: string): void;
  /** What a restart needs to know (server/restart.ts); without it, snapshotOf() works from info alone. */
  snapshot?(): SessionSnapshot;
}

/** A session's state for the restart logic, wherever it runs. */
export function snapshotOf(h: SessionHandle): SessionSnapshot {
  if (h.snapshot) return h.snapshot();
  const i = h.info;
  return { id: i.id, kind: i.kind, title: i.title, sandboxId: i.sandboxId, machineId: i.machineId, status: i.status, unanswered: [], lastFrom: h.lastFrom, ...(i.stoppedOnPurpose ? { stoppedOnPurpose: true } : {}) };
}

const MAX_TOOL_RESULT = 6000;

/** A session's statusDetail while its /compact runs (w518). */
export const COMPACTING = 'compacting the conversation';

/**
 * A compaction FF Factory starts itself (w535, server/autoCompact.ts): why, as the chat line says it ("the context
 * passed 200,000 tokens"). No line in the chat when it starts and no push notification when it ends: one line when it
 * is done, "Compacted: N → M tokens (…)".
 */
export interface AutoCompaction {
  trigger: Exclude<CompactionTrigger, 'person' | 'claude'>;
  reason: string;
}

/** What 'turnEnd' carries besides the session and its text (w535): set when the turn was a compaction, and whose. */
export interface TurnEndMeta {
  compaction?: CompactionTrigger;
  /** The same end again (w11193): the turn kept open for a waiting message ended without it. Nobody is told twice. */
  again?: true;
}

/**
 * What 'compactEnd' carries (w1749): a /compact this session sent finished (`ok`) or failed (`why`), and whether FF Factory
 * started it (server/autoCompact.ts retries those).
 */
export interface CompactEnd {
  ok: boolean;
  /** w11755: what agy wrote, which it keeps in no file the portal reads. */
  summary?: string;
  why?: string;
  auto: boolean;
}

/**
 * The per-turn budget of the coordinators (w2007, lothsahn, 2026-10-24: "Yes, add a per-turn budget cap for orchestrators and
 * the dispatcher to w2007"): the dispatcher and each person's orchestrator, not workers, the ops worker or standing agents.
 * A turn that passes either cap is interrupted once (Session.stopOverBudget) and 'turnBudget' tells Orchestrators.
 *
 * Sizing (measured, portal_logs coordinator_context, the last 8 compaction cycles of the dispatcher, Ben's and lothsahn's
 * orchestrators, 2026-10-24 00:03Z-08:11Z): 637 turns, 1,079 model calls, 1.7 calls a turn; the largest turn in any cycle made
 * at most 30 calls (the cycle's calls minus its other turns'); the context peaked at 112k tokens, so the largest turn read at
 * most ~3.4M tokens. The caps are 5x and 7x those bounds. There is no cap on a reply's output tokens (lothsahn did not choose one).
 * A call counts once however many content blocks arrive for it, subagents' calls too; "read" is input + cache read + cache creation.
 */
export const COORD_TURN_MAX_CALLS = 150;
export const COORD_TURN_MAX_TOKENS_READ = 25_000_000;

/** What 'turnBudget' carries (w2007): the turn's counts when it passed `cap`, when it opened, and the message that started it. */
export interface TurnBudgetHit {
  calls: number;
  tokensRead: number;
  cap: 'calls' | 'tokens';
  since?: string;
  starter?: { from: 'human' | 'orchestrator' | 'system'; text: string };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && 'type' in b ? (b.type === 'text' ? String((b as { text: unknown }).text) : `[${String(b.type)}]`) : ''))
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

/**
 * What the model reads for a message: every message from a person, or from the orchestrator on a person's behalf,
 * starts with whose it is, in every kind of session (w389: a worker read a person's unmarked "Undo the release hold"
 * as the portal owner's and wrote his name on a release decision he never made). Harness messages carry their own tag.
 */
export function promptText(_kind: SessionKind, text: string, from: 'human' | 'orchestrator' | 'system', requestedBy?: Requester): string {
  const who = senderOf(from, requestedBy);
  return who ? `[from ${who}]\n${text}` : text;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s);

/**
 * A finished turn's text as `lastResult` keeps it: whole up to `n` characters, else its start and its last `tail`. The
 * ledger cleanup reads a report's end (the `<id>: still open: …` or `DONE: <id>` line workers end with); keeping only
 * the start cut that off, so a long report saying more was coming let a merge close its request (w424, twice on
 * 2026-10-05). Exported for tests.
 */
export function reportClip(s: string, n = 1200, tail = 800): string {
  if (s.length <= n) return s;
  return `${s.slice(0, n - tail)}\n… (${s.length - n} chars left out) …\n${s.slice(-tail)}`;
}

/** The longest focus a `/compact <focus>` may carry, in characters. */
export const COMPACT_FOCUS_CHARS = 2000;

/**
 * A person's message that is Claude Code's `/compact`, alone or with focus instructions after it (w518): the focus
 * (empty for none), or undefined for any other message. `/compactly` and a `/compact` inside a sentence are messages.
 */
export function compactCommand(text: string): string | undefined {
  const m = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? (m[1] ?? '').replace(/\s+/g, ' ').trim() : undefined;
}

/** The usage of one model call, as the SDK's assistant messages carry it. */
interface CallUsage {
  input_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

const tokens = (n: number) => `${n.toLocaleString('en-US')} tokens`;

/**
 * The transcript line a finished /compact leaves (w518). `before` is Claude Code's own count of the context it compacted
 * (compact_boundary pre_tokens); `after` the context measured once it was done (getContextUsage), or, when that could not
 * be measured, the summary that replaced the conversation (post_tokens), which leaves out the system prompt and tools.
 */
export function compactedLine(before: number, after: { total: number; max?: number } | undefined, summary: number | undefined, ms: number | undefined, auto?: AutoCompaction): string {
  const took = ms ? `, in ${Math.max(1, Math.round(ms / 1000))} s` : '';
  // An automatic one (w535): the one line the chat gets, "Compacted: N → M tokens (why)".
  if (auto) {
    const to = after ? tokens(after.total) : `${summary !== undefined ? tokens(summary) : 'an unknown number of tokens'} (the summary alone: the context after it could not be measured)`;
    return `Compacted: ${before.toLocaleString('en-US')} → ${to} (automatically: ${auto.reason})${took}.`;
  }
  if (after) return `Compacted: the context went from ${tokens(before)} to ${tokens(after.total)}${after.max ? ` (of ${tokens(after.max)})` : ''}${took}, as Claude Code measured it before and after.`;
  return `Compacted: the context was ${tokens(before)}; the summary that replaces it is ${summary !== undefined ? tokens(summary) : 'of unknown size'} (the context after it could not be measured)${took}.`;
}

/**
 * How a new process's first result relates to the session's earlier spend (w859, w1161). The CLI resumes from the total its
 * transcript saved (SDK docs, `total_cost_usd`: "a resumed or forked session continues from the total its transcript
 * saved"), so a first total at or above the last one it reported (`sdkCostUsd`) holds every earlier turn and only the rise
 * is new: the base is what costUsd holds beyond the CLI's total. Below it, the totals began again (nothing saved, a /clear):
 * the whole total is new, and the result says so (`usage.restarted`). Comparing with costUsd instead (before w1161) called
 * every resume after one such restart a restart, since costUsd then runs ahead of the CLI's total for good: each portal
 * restart counted the CLI's whole running total again (about $200 a time on each orchestrator and the dispatcher).
 * A session older than sdkCostUsd keeps the rule before it.
 */
export function firstResultBase(costUsd: number, sdkCostUsd: number | undefined, total: number, carried = false): { base: number; restarted: boolean } {
  if (sdkCostUsd !== undefined) {
    if (total + 1e-9 >= sdkCostUsd) return { base: costUsd - sdkCostUsd, restarted: false };
    // Below it but the CLI's older saved total, not this turn alone (w2007, carriedTotals): the session's figure stays where it was.
    if (carried) return { base: costUsd - total, restarted: false };
    return { base: costUsd, restarted: sdkCostUsd > 0 };
  }
  return total >= costUsd ? { base: 0, restarted: false } : { base: costUsd, restarted: costUsd > 0 };
}

/**
 * The portal's own sessions recorded before sdkCostUsd (w1161: the dispatcher, the orchestrators, the ops worker) take the
 * CLI's total at their last result from the spend record (`lastCost`, the result's own `total_cost_usd`), so their first
 * resume after the update is measured right too. A machine's session is left alone: its daemon keeps its own copy and
 * sends the field once it has this code; one seeded here would go stale under a daemon that does not.
 */
export function seedSdkCost(sessions: Iterable<SessionInfo>, lastCostOf: (sessionId: string) => number | undefined): number {
  let n = 0;
  for (const s of sessions) {
    if (s.sdkCostUsd !== undefined || s.machineId) continue;
    const c = lastCostOf(s.id);
    if (c === undefined || !Number.isFinite(c)) continue;
    s.sdkCostUsd = c;
    n++;
  }
  return n;
}

/**
 * One Claude Code conversation, driven through the Agent SDK in streaming-input mode so a person
 * (or the orchestrator) can keep talking to it, interrupt it and answer its permission prompts.
 * The process is started lazily on the first message and resumed from the SDK session id after
 * a stop or a server restart.
 */
/**
 * The model for a message about to be sent to a session (w1158, server/turnModel.ts): undefined leaves it as it is.
 * `opens`: the message starts a turn rather than joining one.
 */
/**
 * w8996: a coordinator's agy process failed (it did not start, its sign-in or quota was refused, it exited): the chat line
 * that says it falls back to Claude for now, when it does (the next start's options then name Claude), else undefined.
 */
export type AgyFailed = (info: SessionInfo, why: string) => string | undefined;
export type TurnModelPick = (info: SessionInfo, from: 'human' | 'orchestrator' | 'system', text: string, opens: boolean) => { model: string; kind: string } | undefined;

/**
 * w11864: spawns Claude Code on the portal's spawn thread / helper process so slow OS process creation (CreateProcess on
 * Windows, fork on Linux) never blocks the portal's main event loop. Drains stderr and forwards it to options.stderr if set.
 */
function offThreadClaudeSpawner(onStderr?: (data: string) => void) {
  return (s: SpawnOptions): SpawnedProcess => {
    const child = spawnOffThread(s.command, s.args, { cwd: s.cwd, env: s.env, signal: s.signal, windowsHide: true });
    const dec = new StringDecoder('utf8');
    child.stderr.on('data', (chunk: Buffer) => {
      const text = dec.write(chunk);
      if (text) onStderr?.(text);
    });
    child.stderr.on('end', () => {
      const tail = dec.end();
      if (tail) onStderr?.(tail);
    });
    return child as unknown as SpawnedProcess;
  };
}

/**
 * w5563: the claude process's pid, for the seal taken once it has exited: from the SDK's own spawn (its onProcessSpawned
 * hook, in its code since 0.3.x but not in its types; transcriptSeal.test.ts fails when it goes) or a custom spawner's child.
 */
function watchPid(options: Options, gen: SealGen) {
  const o = options as Options & { onProcessSpawned?: (pid: number, info?: unknown) => void };
  const before = o.onProcessSpawned;
  o.onProcessSpawned = (pid, info) => {
    gen.pid = pid;
    before?.(pid, info);
  };
  const custom = options.spawnClaudeCodeProcess;
  if (custom)
    options.spawnClaudeCodeProcess = (s) => {
      const child = custom(s);
      const pid = (child as { pid?: unknown }).pid;
      if (typeof pid === 'number') gen.pid = pid;
      else
        (child as { once?: (e: string, f: () => void) => void }).once?.('spawn', () => {
          const p = (child as { pid?: unknown }).pid;
          if (typeof p === 'number') gen.pid = p;
        });
      return child;
    };
}

/** A harness message held for the end of a person's turn (w5931); `built` when it was in the input already and taken back. */
/** w11755: what the process starting now begins a new conversation with after a move between runtimes (server/moveStart.ts), or undefined; it may put `info.sdkSessionId` back. */
export type HandOffHook = (info: SessionInfo, comingAgain: ReadonlySet<string>) => HandOffStart | undefined;

const withoutImages = ({ images: _images, ...m }: Unanswered & { images?: ImageInput[] }): Unanswered => m;

type Held = { text: string; from: 'human' | 'orchestrator' | 'system'; uuid: string; images: ImageInput[]; requestedBy?: Requester; attachments: DeliveredAttachment[]; relay?: boolean; built?: { msg: SDKUserMessage; entry: Unanswered & { attachments?: DeliveredAttachment[] } } };

export class AgentSession implements SessionHandle {
  readonly info: SessionInfo;
  private q?: Query;
  /** A resumed process start() has not launched yet (w3855, launchResumed): what its messages add to the tally waits for it. */
  private launching?: { userChars: number[] };
  /**
   * w5931: harness messages to an orchestrator sent while a turn its person started is open. They wait here and go once the
   * turn ends, so the turn answers the person: on 2026-11-26 a [dispatch] joined lothsahn's turn after the deploy and the
   * turn's only text was about it, while his four questions were answered in its thinking alone. Kept through a restart
   * (snapshot's unanswered); a stop on purpose drops them as it drops what is unanswered.
   */
  private held: Held[] = [];
  /** w5931: the launch's steps' times, for the journal lines that follow it to its first reply and its first turn's end. */
  private launchClock?: { spawnedAt: number; askedAt: number; init?: boolean; text?: boolean };
  /** w5888: a resumed process's launch, timed from the ask to its first answer; logged once then. */
  private resumeClock?: ResumeClock;
  private input?: InputQueue;
  private abort?: AbortController;
  private readonly pending = new Map<string, { resolve: (r: PermissionResult) => void; seq: number; input: Record<string, unknown>; toolName?: string }>();
  /** w5914's loop guard: the shell commands nudged toward another route in this turn (server/bashNudge.ts nudgeKey). */
  private readonly nudged = new Set<string>();
  /** What the main agent said last (w5914: its "no other route" reason when the call's description has none). */
  private lastSaid = '';
  /** Who sent the message that started the current turn; the orchestrator only hears about turns it started. */
  lastFrom: 'human' | 'orchestrator' | 'system' = 'human';
  /** The last message's uuid (turnId without a turn, w1867). */
  private lastUuid?: string;
  private costBase = 0;
  /** Set once the CLI has sent a session_state_changed; until then `result` doubles as turn end. */
  private stateEvents = false;
  private backgroundTasks = 0;
  private lastTurnText = '';
  private firstResult = true;
  /** Messages sent but not yet answered by a finished turn, by uuid: what a restart would cut off. */
  private readonly outstanding = new Map<string, Unanswered & { attachments?: DeliveredAttachment[]; images?: ImageInput[] }>();
  /** w11856: origin of recently sent messages by uuid, so session_state_changed(running) with user_message_uuid always seats the true sender. */
  private readonly sentFrom = new Map<string, { from: 'human' | 'orchestrator' | 'system'; relay?: boolean }>();
  /** The message the current turn answers first (w607): its sender is turnFrom. Cleared when the turn ends. */
  private turnStarter?: { uuid: string; from: 'human' | 'orchestrator' | 'system' };
  /**
   * A third party's relayed text joined the turn they started (w5507, narrowed by w5896): turnRelayed. FF Factory's own
   * notices (a [worker update], a [dispatch], a [ledger] line, a check-in) join without it. Cleared with turnStarter.
   */
  private relayedInTurn = false;
  /** w11755: the hand-off this process starts from holds a third party's text nobody answered: the turn that reads it is relayed. */
  private leadRelayed = false;
  /** w11755: the older messages a new one stands for, by the new one's uuid (standIn). */
  private readonly standIns = new Map<string, string[]>();
  /** w11193: this process's results name the messages they answered, so one no result named was not answered. */
  private listsAnswers = false;
  /** w11193: a result came since the last idle (or the process's start). */
  private resultSinceIdle = false;
  /** w11193: a turn that ended leaves messages unread: what its listeners send now waits as it would in the next one's. */
  private seating = false;
  /** w11193: the message the turn was kept open for (keepUnread), and the timer that ends it if the agent never takes it up. */
  private kept?: { uuid: string; timer?: NodeJS.Timeout };
  /** Stopped or interrupted by a person or the orchestrator since its last message: a restart leaves it alone. */
  private stoppedOnPurpose = false;
  private graceTimer?: NodeJS.Timeout;
  /** The /compact in progress (w518): the uuid of its message, when it was sent, and FF Factory's reason when it started it (w535). */
  private compacting?: { uuid: string; at: number; auto?: AutoCompaction };
  /** The last compaction's trigger until a message comes after it (w535): its end is no turn of a person's. */
  private compactTurn?: CompactionTrigger;
  /** The session's spend when its current turn opened (w535): what the turn's cost is measured from. */
  private costAtTurnOpen = 0;
  /** A coordinator's model calls in the current turn, by message id (a call's content blocks arrive as separate messages), and what they read (w2007). */
  private readonly turnCalls = new Set<string>();
  private turnTokensRead = 0;
  /** The budget stopped this turn already: once per turn, whatever the stream still delivers before the CLI's result. */
  private turnOverBudget = false;
  /** The uuids of /compact messages not answered yet: their results are no turn a person reads. */
  private readonly compactUuids = new Set<string>();
  /** Where this session's context tokens go (w859, shared/spend.ts): read per turn into the result event's usage. */
  private meter = new ContextMeter();
  /** The model call the meter's tally was last saved after (w1484): a call's later content blocks change nothing worth saving. */
  private meterSavedAt?: string;
  /**
   * Claude Code's own transcript of this process's conversation, read before each model call for what the stream never shows
   * (w1556, server/cliTranscript.ts). `tail` once the file is found; a new conversation's file appears with its first message.
   */
  private cli?: { cwd: string; env: NodeJS.ProcessEnv; fromStart: boolean; misses: number; tail?: CliTranscriptTail; written: { bytes: number; stale: number; told?: boolean } };
  private readonly store: SessionSink;
  private readonly makeOptions: OptionsFactory;
  private readonly events: EventEmitter;
  /** The coordinators' per-turn model (w1158); workers have none. */
  private readonly pickModel?: TurnModelPick;
  /** The model the live process answers with now: set at its start, changed by setModel (w1158). */
  private liveModel?: string;
  /** w2653: the reasoning effort this process was started with (absent: none passed, the CLI's own default). */
  private liveEffort?: string;
  /** w5563: this process's conversation and its transcript's running hash (SealGen). */
  private sealGen?: SealGen;

  /** w8996: what a failed agy process of this session does (AgyFailed); this process runs on agy (agyRun). */
  private readonly agyFailed?: AgyFailed;
  private agyRun = false;
  private readonly handOff?: HandOffHook;
  /** w11755: messages about to be sent again, by the uuid they had: a hand-off written meanwhile says they come again. */
  private comingAgain: string[] = [];
  private leadChars = 0;
  /** w9304: the conversation this process was started to resume (undefined: a fresh one). */
  private resumedFrom?: string;

  constructor(info: SessionInfo, store: SessionSink, makeOptions: OptionsFactory, events: EventEmitter, pickModel?: TurnModelPick, agyFailed?: AgyFailed, handOff?: HandOffHook) {
    this.info = info;
    this.store = store;
    this.makeOptions = makeOptions;
    this.events = events;
    this.pickModel = pickModel;
    this.agyFailed = agyFailed;
    this.handOff = handOff;
    // A turn left open by a restart is measured from here, not from zero (w1161: the whole session's spend read as one turn).
    this.costAtTurnOpen = info.costUsd;
  }

  get live() {
    return !!this.q;
  }

  /** A compaction is running (w518, w535). */
  get compactingNow() {
    return !!this.compacting;
  }

  get turnFrom(): 'human' | 'orchestrator' | 'system' {
    return this.turnStarter?.from ?? this.lastFrom;
  }

  get turnRelayed(): boolean {
    return this.turnStarter?.from === 'human' && this.relayedInTurn;
  }

  get turnId(): string | undefined {
    return this.turnStarter?.uuid ?? this.lastUuid;
  }

  /** The turn is over: nothing is waiting for an answer, and the next message starts a turn of its own. */
  private clearOutstanding() {
    this.outstanding.clear();
    this.turnStarter = undefined;
    this.relayedInTurn = false;
    this.unkeep();
  }

  /** w11856: drop already-pulled messages from outstanding while keeping any still queued in this.input (stopToCompact / interrupt). */
  private clearDeliveredOutstanding() {
    const queued = this.input?.queuedUuids();
    if (!queued?.size) return this.clearOutstanding();
    for (const u of [...this.outstanding.keys()]) if (!queued.has(u)) this.outstanding.delete(u);
    this.turnStarter = undefined;
    this.relayedInTurn = false;
    this.unkeep();
  }

  standIn(uuid: string, of: string[]) {
    this.standIns.set(uuid, of);
  }

  private standsFor(uuid: string): { standsFor?: string[] } {
    const of = this.standIns.get(uuid);
    this.standIns.delete(uuid);
    return of?.length ? { standsFor: of } : {};
  }

  private unkeep() {
    clearTimeout(this.kept?.timer);
    this.kept = undefined;
  }

  /** The first message still waiting starts the next turn (w607), relayed (w5507) when a third party's relayed text waits behind theirs (w5896). */
  private seatNext(): boolean {
    const next = this.outstanding.entries().next();
    if (!next.done) this.turnStarter = { uuid: next.value[0], from: next.value[1].from };
    this.relayedInTurn = !next.done && [...this.outstanding].some(([u, x]) => u !== next.value[0] && x.from !== 'human' && !!x.relay);
    return !next.done;
  }

  /**
   * The agent said idle. That is the end of its turn, but not always of what was sent: a message sent as the turn ends is
   * read after it (Claude Code sends the idle first), and agy says idle after each message with the rest still queued.
   * w11193: lothsahn's click on Ben's question arrived 157 ms before a turn's result, this idle forgot it, the harness
   * messages held for that turn opened "the next one", and the click's own turn counted as the harness's: the answer was
   * filed as a note that answers nothing. So an orchestrator's messages that no result named keep their turn, in order.
   */
  private turnIdle() {
    // Said again before the agent took up what the turn is open for: nothing new ended (the timer bounds the wait).
    if (this.kept?.timer) return;
    const unread = this.info.kind === 'orchestrator' && this.listsAnswers && this.resultSinceIdle && this.outstanding.size > 0;
    this.resultSinceIdle = false;
    this.endTurn(unread);
  }

  private endTurn(unread: boolean, again = false) {
    if (unread) this.seatNext();
    else this.clearOutstanding();
    // w5914: a shell command still waiting (a background subagent's, w5869) has nobody to read its answer now.
    this.denyShellPending(TURN_ENDED_WHILE_WAITING);
    this.nudged.clear();
    this.update({ status: this.pending.size ? 'waiting_permission' : 'idle', turnOpenSince: undefined });
    this.store.flushSoon?.();
    this.seating = unread;
    try {
      // Between the turns: an orchestrator at the hard limit compacts here (w9025), ahead of the messages that wait.
      this.emitTurnEnd(this.lastTurnText, again);
    } finally {
      this.seating = false;
    }
    if (unread && this.q && this.seatNext()) {
      // The harness's own turn is next: what was held for the person's goes now, behind it, not after all that comes later.
      if (this.turnStarter?.from !== 'human') {
        this.flushHeld();
        this.seatNext();
      }
      this.keepUnread();
    } else this.flushHeld();
  }

  /** w11193: the next turn is open for the message that waits (turnStarter), until its result, or until the agent shows no sign of it. */
  private keepUnread() {
    this.costAtTurnOpen = this.info.costUsd;
    this.resetTurnBudget();
    this.update({ status: this.pending.size ? 'waiting_permission' : 'running', turnOpenSince: new Date().toISOString() });
    this.store.flushSoon?.();
    const q = this.q;
    const wait = () => {
      const timer = setTimeout(() => {
        if (this.q !== q || this.kept?.timer !== timer) return;
        if (this.compacting) return wait();
        console.log(`sessions: ${this.info.id}: its agent took up none of the ${this.outstanding.size} waiting message(s) in ${secs(unreadWaitMs)}: the turn ends (w11193)`);
        this.endTurn(false, true);
      }, unreadWaitMs);
      timer.unref?.();
      this.kept = { uuid: this.turnStarter!.uuid, timer };
    };
    this.unkeep();
    wait();
  }

  /** w11193: the agent works again, so it took up what the turn is open for. */
  private tookUp() {
    if (!this.kept?.timer) return;
    clearTimeout(this.kept.timer);
    this.kept.timer = undefined;
  }

  /** w5931: the turn ended (or its process did): the harness messages held for it go now, the first opening a turn of its own. */
  private flushHeld() {
    if (!this.held.length || this.info.turnOpenSince) return;
    const held = this.held.splice(0);
    console.log(`sessions: ${this.info.id}: ${held.length} harness message${held.length === 1 ? '' : 's'} held for its person's turn delivered now (w5931)`);
    for (const h of held) {
      try {
        if (h.built && this.q) this.deliver(h.text, h.from, h.uuid, [], h.built.entry.requestedBy, [], !!h.relay, h.built);
        else this.send(h.text, h.from, h.uuid, h.images, h.requestedBy, h.attachments, !!h.relay);
      } catch (e) {
        this.store.append(this.info.id, { kind: 'error', text: `A message held for the end of a person's turn could not be delivered: ${(e as Error).message}. It began: ${clip(h.text, 200)}` });
      }
    }
  }

  private update(patch: Partial<SessionInfo>) {
    Object.assign(this.info, patch, { lastActivityAt: new Date().toISOString() });
    this.store.putSession(this.info);
  }

  /** Queue a user message; returns its uuid, which the answering turn's result lists in `answers`. */
  send(text: string, from: 'human' | 'orchestrator' | 'system' = 'human', uuid: string = randomUUID(), images: ImageInput[] = [], requestedBy?: Requester, attachments: DeliveredAttachment[] = [], relay = false, joins = false): string {
    // The dry run (server/dryRun.ts): the last word on any process start, whoever sends.
    const no = this.q ? undefined : dryRunStartRefusal(this.info, from);
    if (no) throw new Error(`not started: ${no}`);
    // A person's message (or the orchestrator's on a person's behalf) says who this session now works for; the
    // harness's own messages carry the person they are about, but do not change that.
    if (requestedBy && from !== 'system') this.info.lastRequestedBy = requestedBy;
    // w5931: the harness waits for its person's turn to end (held), so that turn answers them. What comes of that person
    // joins their turn: a relay about them (the rest of the FFBox turn that carried their own words, w831) or their own act
    // (`joins`: a reaction they clicked, which the transcript must show at once).
    const theirs = (relay || joins) && !!requestedBy && this.outstanding.get(this.turnStarter?.uuid ?? '')?.requestedBy?.userId === requestedBy.userId;
    if (from !== 'human' && !theirs && this.info.kind === 'orchestrator' && this.q && (this.info.turnOpenSince || this.seating) && this.turnStarter?.from === 'human') {
      this.held.push({ text, from, uuid, images, requestedBy, attachments, ...(relay ? { relay } : {}) });
      return uuid;
    }
    // w5931: a person's message to a process still launching goes ahead of the harness messages waiting in its input, which
    // nothing has read yet: they wait for the person's turn to end.
    if (from === 'human' && this.info.kind === 'orchestrator' && this.launching && this.turnStarter && this.turnStarter.from !== 'human') {
      const back = this.input!.take((m) => this.outstanding.get(m.uuid ?? '')?.from !== 'human');
      for (const m of back) {
        const entry = this.outstanding.get(m.uuid!)!;
        this.outstanding.delete(m.uuid!);
        this.held.push({ text: entry.text, from: entry.from, uuid: m.uuid!, images: [], attachments: [], ...(entry.relay ? { relay: true } : {}), built: { msg: m, entry } });
      }
      if (back.length) {
        this.turnStarter = undefined;
        this.relayedInTurn = false;
      }
    }
    if (from === 'human' && this.launching) pumpLaunches();
    return this.deliver(text, from, uuid, images, requestedBy, attachments, relay);
  }

  /** The message goes to the process (send, or a held one at its turn's end, w5931); `built`: shown and in the tally already. */
  private deliver(text: string, from: 'human' | 'orchestrator' | 'system', uuid: string, images: ImageInput[], requestedBy: Requester | undefined, attachments: DeliveredAttachment[], relay: boolean, built?: Held['built']): string {
    // w11193: the message that starts an orchestrator's process opens its turn: a turn whose process ended lends nothing to the next one's (a
    // report that came after a crash in a person's turn ran as theirs), and the new process never read what was left of it.
    if (!this.q && this.info.kind === 'orchestrator') this.clearOutstanding();
    const opensTurn = !this.info.turnOpenSince || !this.turnStarter;
    // A coordinator's turn runs on its own model or the routine one (w1158): chosen before its message reaches the process.
    const pick = this.pickModel?.(this.info, from, text, opensTurn);
    if (!this.q) this.start(pick?.model);
    // w8996: a process on agy answers on its Gemini model: the Claude per-turn models are not its
    else if (pick && pick.model !== this.liveModel && !this.agyRun) this.switchModel(pick.model, pick.kind);
    // The message that opens a turn decides whose it is (w607); one sent while it runs joins it without changing that.
    // w11856: if earlier queued messages remain in outstanding (e.g. still waiting in this.input after stopToCompact/interrupt),
    // seat the first queued message rather than the newly appended one.
    if (opensTurn) {
      if (this.outstanding.size > 0) {
        this.seatNext();
      } else {
        this.turnStarter = { uuid, from };
        this.relayedInTurn = this.leadRelayed;
      }
    }
    // w5507: a third party's text relayed (an FFBox hand-over, another person's message_person) joining a turn they started
    // marks the turn relayed, so a gate reserved for their own words asks for those words (turnRelayed), and says so to
    // the agent at its end. w5896 (lothsahn: "when other messages come in it doesn't override the setting"): FF Factory's
    // own notices (a [worker update], a [dispatch], a [ledger] line) join it as data, marked, and the turn stays theirs.
    else if (from !== 'human' && this.turnStarter?.from === 'human') {
      if (relay) this.relayedInTurn = true;
      const mark = relay ? RELAYED_MARK : JOINED_MARK;
      if (this.info.kind === 'orchestrator' && text && !text.endsWith(RELAYED_MARK) && !text.endsWith(JOINED_MARK)) text = `${text}\n\n${mark}`;
    }
    this.leadRelayed = false;
    this.lastFrom = from;
    this.lastUuid = uuid;
    this.stoppedOnPurpose = false;
    clearTimeout(this.graceTimer);
    const metaFrom = built ? built.entry.from : from;
    const metaRelay = built ? !!built.entry.relay : relay;
    this.sentFrom.set(uuid, { from: metaFrom, ...(metaRelay ? { relay: true } : {}) });
    if (this.sentFrom.size > 200) this.sentFrom.delete(this.sentFrom.keys().next().value!);
    if (built) {
      this.outstanding.set(uuid, built.entry);
      this.input!.pushMessage(built.msg);
    } else {
      this.outstanding.set(uuid, { text, from, ...(requestedBy ? { requestedBy } : {}), ...(attachments.length ? { attachments } : {}), ...(relay ? { relay } : {}), ...(images.length ? { images } : {}) });
      // Images arrive stored already (with an id) or are kept here, so the transcript can show them.
      const refs = images.map((i) => ({ id: i.id ?? this.store.saveImage(this.info.id, i.mediaType, i.data), mediaType: i.mediaType }));
      this.store.append(this.info.id, { kind: 'user', text, from, uuid, ...(refs.length ? { images: refs } : {}), ...(attachments.length ? { attachments } : {}), ...(requestedBy ? { requestedBy } : {}), ...(relay ? { relay } : {}), ...this.standsFor(uuid) });
      // A process still being launched (w3855) has not resumed its tally yet: what the message adds goes in after it does.
      if (this.launching) this.launching.userChars.push(text.length + 200 + refs.length * IMAGE_CHARS);
      else this.meter.addUser(text.length + 200 + refs.length * IMAGE_CHARS);
      // The files come after the text, as a block the agent reads as data (shared/attachments.ts).
      const files = attachmentBlock(attachments, this.info.kind === 'orchestrator' ? 'orchestrator' : 'worker');
      // w9224: drain any batched display-only notices shown in chat since this personal orchestrator's last real turn.
      let digest = '';
      if (this.info.kind === 'orchestrator' && this.info.orchestratorRole === 'personal' && (this.info.displayDigest?.length || this.info.displayDigestOmitted)) {
        digest = formatDisplayDigest(this.info.displayDigest ?? [], this.info.displayDigestOmitted ?? 0);
        this.info.displayDigest = undefined;
        this.info.displayDigestOmitted = undefined;
      }
      const promptParts = [text, digest, files].filter(Boolean);
      const modelInput = promptText(this.info.kind, promptParts.join('\n\n'), from, requestedBy);
      this.input!.push(modelInput, uuid, images);
    }
    const opens = !this.info.turnOpenSince;
    // A message after a compaction: the turn that ends next is this message's, not the compaction's (w535).
    this.compactTurn = undefined;
    if (opens) {
      this.costAtTurnOpen = this.info.costUsd;
      this.resetTurnBudget();
      this.nudged.clear();
    }
    // w5914 (lothsahn: "When you deny a bash request the harness should remove the card from my panel"): a message from a
    // person or an orchestrator that reaches a worker while its shell command waits for a person (w5869's "use Edit
    // instead") answers that command: it is denied, so the card clears and the worker reads the message.
    if (from !== 'system') this.denyShellPending(MESSAGE_WHILE_WAITING);
    // w1949: a refused editor start (SessionInfo.editorRefused) is the wait of the stop it ended; a new turn tries again.
    this.update({ status: 'running', statusDetail: undefined, ...(opens ? { turnOpenSince: new Date().toISOString(), editorRefused: undefined } : {}) });
    if (opens) this.store.flushSoon?.();
    return uuid;
  }

  /**
   * Compact the conversation now (w518): Claude Code's own `/compact [focus]`, sent as a message of its own (without
   * the sender line, which would make it text). Between turns only: mid-turn it throws, and nothing is sent. A stopped
   * session resumes for it. Messages that arrive meanwhile (a wake_me, a timer, a worker's report) wait in the input
   * and are answered after it, with the compacted history. Progress goes to the transcript as system lines.
   */
  compact(instructions = '', by?: Requester, auto?: AutoCompaction): string {
    if (this.compacting) throw new Error('it is compacting already');
    if (isMidTurn(this.info)) throw new Error(`it is mid-turn (${this.info.status.replace('_', ' ')}); /compact runs between turns, so send it again once this turn has ended, or stop the turn first`);
    if (!this.info.sdkSessionId) throw new Error('there is no conversation to compact yet');
    const no = this.q ? undefined : dryRunStartRefusal(this.info, 'human');
    if (no) throw new Error(`not started: ${no}`);
    const focus = instructions.replace(/\s+/g, ' ').trim();
    if (focus.length > COMPACT_FOCUS_CHARS) throw new Error(`the focus is ${focus.length} characters; keep it to ${COMPACT_FOCUS_CHARS}`);
    if (!this.q) this.start();
    // w11755: the runtime changed as it started: the conversation that grew stays behind, and the new one is empty until its next message.
    if (this.info.handOff) {
      setImmediate(() => {
        if (this.info.turnOpenSince) return;
        this.update({ status: 'idle', statusDetail: undefined });
        this.compactTurn = auto?.trigger ?? 'person';
        this.events.emit('compactEnd', this, { ok: true, auto: !!auto } satisfies CompactEnd);
        this.emitTurnEnd(this.lastTurnText);
      });
      const line = 'Nothing to compact: this chat has just moved to its other runtime, and its next message starts a new conversation from the last summary and what was said since.';
      if (!auto) this.store.append(this.info.id, { kind: 'system', text: line });
      return line;
    }
    const uuid = randomUUID();
    this.compacting = { uuid, at: Date.now(), ...(auto ? { auto } : {}) };
    this.compactTurn = auto?.trigger ?? 'person';
    this.compactUuids.add(uuid);
    // An automatic one (w535) leaves one line, when it is done; a person's says at once that it started.
    if (!auto) this.store.append(this.info.id, { kind: 'system', text: `Compacting this conversation${by ? ` (asked by ${by.displayName})` : ''}${focus ? `, with the focus: ${focus}` : ''}. Messages that arrive meanwhile are answered after it.` });
    // w9025: ahead of the messages its process has not read yet. agy reads one message per turn and says idle after each, so a
    // burst sent mid-turn ran turn after turn ahead of a /compact pushed behind it (204dd77f: 284,524 tokens at the hard limit).
    this.input!.pushFirst(`/compact${focus ? ` ${focus}` : ''}`, uuid);
    this.update({ status: 'running', statusDetail: COMPACTING });
    return 'Compacting the conversation; the chat says when it is done.';
  }

  /** The /compact ended without a boundary (it failed, or the process went): say so, and the turn's end says it too. */
  private compactFailed(why: string) {
    if (!this.compacting) return;
    const auto = this.compacting.auto;
    this.compacting = undefined;
    const line = `The ${auto ? 'automatic ' : ''}compaction failed: ${why}.`;
    // An automatic one's failure is no reply a person waits for: the last turn's text stays (w535).
    if (!auto) this.lastTurnText = line;
    this.store.append(this.info.id, { kind: 'error', text: line });
    if (this.info.statusDetail === COMPACTING) this.update({ statusDetail: undefined });
    this.events.emit('compactEnd', this, { ok: false, why, auto: !!auto } satisfies CompactEnd);
  }

  /** The context in use now, as Claude Code measures it (getContextUsage), or undefined when it cannot say within 20 s. */
  private async contextNow(q: Query): Promise<{ total: number; max: number } | undefined> {
    if (typeof q.getContextUsage !== 'function') return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const u = await Promise.race([q.getContextUsage({ detail: 'full' }), new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), 20_000)))]);
      return u && Number.isFinite(u.totalTokens) ? { total: u.totalTokens, max: u.maxTokens } : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The live process answers from its next API call on with `model` (w1158): the SDK's setModel, a control message
   * written before the next user message, so the turn that message opens runs on it (measured: one session, five turns,
   * each answered by the model asked for). The transcript says so, one line per change.
   */
  private switchModel(model: string, kind: string) {
    const q = this.q;
    if (!q) return;
    const from = this.liveModel;
    this.liveModel = model;
    // A process not launched yet (w3855) starts on it: launchResumed reads liveModel when it starts the process.
    if (this.launching) {
      this.store.append(this.info.id, { kind: 'system', text: `Model: ${model} from this turn on (${kind === 'routine' ? 'a turn no person started' : kind === 'person' ? "a person's own message" : 'a decision turn'}; w1158).` });
      return;
    }
    void q.setModel(model).catch((e: unknown) => {
      // The next turn runs on the old model; the next message tries again.
      if (this.q === q && this.liveModel === model) this.liveModel = from;
      this.store.append(this.info.id, { kind: 'error', text: `Could not switch to ${model}: ${e instanceof Error ? e.message : String(e)}` });
    });
    this.store.append(this.info.id, { kind: 'system', text: `Model: ${model} from this turn on (${kind === 'routine' ? 'a turn no person started' : kind === 'person' ? "a person's own message" : 'a decision turn'}; w1158).` });
  }

  private start(model?: string) {
    this.listsAnswers = false; // the new process has said nothing yet (w11193)
    this.resultSinceIdle = false;
    this.input = new InputQueue();
    this.abort = new AbortController();
    const base = this.makeOptions(this.info);
    // w11755: until the new side has answered, each start begins a new conversation from a hand-off written again. Before `resume` below.
    if (this.info.handOff) {
      this.info.sdkSessionId = undefined;
      this.meter = new ContextMeter();
      this.info.handOffOpen = undefined;
    }
    const lead = this.info.handOff ? this.handOff?.(this.info, new Set([...this.comingAgain, ...this.held.map((h) => h.uuid)])) : undefined;
    if (lead) {
      this.input.leadWith(lead);
      this.leadRelayed = !!lead.relayed;
      if (lead.open?.length) this.update({ handOffOpen: lead.open });
      // A process started fresh begins its tally after this (launching is unset: nothing is resumed).
      this.leadChars = lead.text.length + lead.images.length * IMAGE_CHARS;
    }
    // w8628: the ops worker's process lives one job and takes its model from the job's person (Agents.opsOptions), not the last job's.
    this.liveModel = model ?? (this.info.kind === 'ops' ? base.model : undefined) ?? this.info.model ?? base.model;
    this.liveEffort = base.effort === undefined ? undefined : String(base.effort);
    const options: Options = {
      ...base,
      model: this.liveModel,
      permissionMode: this.info.permissionMode,
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      abortController: this.abort,
      canUseTool: (toolName, input, { signal, blockedPath, decisionReason, agentID }) => this.askPermission(toolName, input, signal, blockedPath, decisionReason, agentID),
      ...(this.info.sdkSessionId ? { resume: this.info.sdkSessionId } : {}),
      // Opt in to session_state_changed: the authoritative "turn is over" signal. A `result` alone is
      // not — background subagents and tasks can re-invoke the session after it.
      // Git fails fast instead of hanging on a credential prompt nobody will answer (an orphaned
      // `git fetch` once sat at an askpass prompt for hours).
      env: { ...(base.env ?? process.env), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    };
    this.tempDir = typeof options.env?.TMPDIR === 'string' ? options.env.TMPDIR : undefined;
    this.cwd = typeof options.cwd === 'string' ? options.cwd : undefined;
    // w3686: a worker watches its own temp folder (server/tempSizeHook.ts), beside the PostToolUse hooks the options already carry
    // (the read-chain nudge). Its 'tempSize' signal reaches the portal's ledger the way 'rateLimit' does (machine/agentHost.ts SIGNALS).
    if (this.info.kind === 'worker' && this.tempDir && /^ffa-/i.test(path.basename(this.tempDir))) {
      const watch = tempSizeHook(this.tempDir, ({ total, biggest, step }) => this.events.emit('tempSize', this, { total, biggest, step }));
      // w5554: and hears when its host ended its tools at a cap (machine/workerCaps.ts, server/workerCapNotes.ts).
      // w5885: and is told to wait for an ffu slot when it builds ffu without one (server/ffuSlotBuildHook.ts, warn-only).
      const env = options.env as Record<string, string | undefined> | undefined;
      const root = env?.FF_WORKER_ROOT;
      const slotNote = root ? [ffuSlotBuildHook({ root, session: env?.FF_SESSION_ID || this.info.id, env })] : [];
      // w6008: and is told when its shell wrote into /tmp or another system temp folder outside ffw (server/tmpWriteFence.ts, warn-only).
      const tmpNote = tmpWriteHook({ root, temp: this.tempDir, sandbox: this.cwd, env, session: env?.FF_SESSION_ID || this.info.id });
      options.hooks = { ...options.hooks, PostToolUse: [...(options.hooks?.PostToolUse ?? []), { hooks: [watch, capNotesHook(), ...slotNote, tmpNote] }], PostToolUseFailure: [...(options.hooks?.PostToolUseFailure ?? []), { hooks: [closedTempHook({ temp: this.tempDir, sandbox: this.cwd, env: options.env })] }] };
    }
    this.costBase = this.info.costUsd;
    // The conversation goes on in a new process (w1484): its history stays in its categories when its tally was kept, or is rebuilt
    // from Claude Code's transcript when it was not (w1556). From here on the transcript's new lines say what the stream does not.
    const sid = this.info.sdkSessionId;
    const cwd = typeof options.cwd === 'string' ? options.cwd : process.cwd();
    this.resumedFrom = sid;
    this.agyRun = isAgyEnv(options.env as Record<string, string | undefined>);
    if (this.agyRun) {
      // w8912: on agy (server/agyQuery.ts) there is no Claude Code transcript to tail or seal: agy keeps its own conversation,
      // resumed over ACP by the id its init gave (sdkSessionId).
      this.cli = undefined;
      this.sealGen = undefined;
      this.firstResult = true;
      this.backgroundTasks = 0;
      this.info.backgroundTasks = undefined;
      this.info.backgroundJobs = undefined;
      this.q = runAgy({ prompt: this.input!, options: { ...options, model: this.liveModel ?? options.model } });
    } else this.startClaude(sid, cwd, options);
    // What this process runs on, whatever the config says later (the account meters, docs/accounts.md).
    this.update({ status: 'starting', account: accountKeyOf(options.env ?? process.env) });
    if (this.leadChars) this.meter.addUser(this.leadChars);
    this.leadChars = 0;
    void this.consume(this.q!, this.abort);
  }

  /** Claude Code's start: its transcript tailed and sealed (w5563), resumed through launchResumed. */
  private startClaude(sid: string | undefined, cwd: string, options: Options) {
    this.cli = { cwd, env: options.env ?? process.env, fromStart: !sid, misses: 0, written: { bytes: 0, stale: 0 } };
    // w5563: a new conversation's id is ours from the start, so a fence can name its transcript before the process writes it.
    const gen: SealGen = { sid: sid ?? randomUUID(), fresh: !sid, cwd, env: this.cli.env };
    this.sealGen = gen;
    if (!sid) options.sessionId = gen.sid;
    // w11864: when no custom spawner was supplied (e.g. Windows portals), start Claude Code off the main thread.
    if (!options.spawnClaudeCodeProcess && spawnThreadOn()) options.spawnClaudeCodeProcess = offThreadClaudeSpawner(options.stderr);
    watchPid(options, gen);
    this.firstResult = true;
    // A new process: the last one's background tasks ended with it.
    this.backgroundTasks = 0;
    this.info.backgroundTasks = undefined;
    this.info.backgroundJobs = undefined;
    this.q = sid ? this.launchResumed(sid, options) : runQuery({ prompt: this.input!, options });
  }

  /** `abort` is this query's own: a stop and a quick restart (a fresh job) replace this.abort before this one ends. */
  private async consume(q: Query, abort: AbortController) {
    let crashed: string | undefined;
    let fellBack: string | undefined;
    let lost: SessionInfo['conversationLost'];
    try {
      for await (const m of q) {
        // After stop() this query is no longer the session's: a buffered state event must not mark a stopped session idle.
        if (this.q !== q) break;
        if (m.type !== 'system' && this.resumeClock) this.resumeDone('answered');
        this.handle(m);
      }
      if (this.q === q) this.update({ status: 'stopped', statusDetail: undefined });
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      // Its own controller (w638): the next process's, already started, would make this stop read as an error.
      const aborted = abort.signal.aborted;
      if (!aborted) this.store.append(this.info.id, { kind: 'error', text: msg });
      // w9304: the conversation it resumed is not in its runtime's store (moved to another runtime, a lost transcript). The id
      // can never resume again: it goes, and the mark tells the portal to start it fresh with a hand-off (conversationHeal.ts).
      const lostId = !aborted && this.q === q ? LOST_CONVERSATION.exec(msg)?.[1] : undefined;
      lost = lostId && lostId === this.resumedFrom ? lostConversationMark(this.info.conversationLost, lostId) : undefined;
      if (this.q === q) this.update({ status: aborted ? 'stopped' : 'error', statusDetail: aborted ? undefined : clip(msg, 300), ...(lost ? { sdkSessionId: undefined, conversationLost: lost } : {}) });
      if (lost) this.store.append(this.info.id, { kind: 'system', text: lost.heal ? `Its conversation ${lost.id} could not be resumed (it is not in its runtime's store): FF Factory starts it again in a new conversation, with a hand-off from this transcript and the message it had not answered (w9304).` : `Its conversation ${lost.id} could not be resumed (it is not in its runtime's store), and one was lost less than an hour before: not started again by itself (w9304's loop guard). Its next message starts a new conversation.` });
      if (!aborted) crashed = msg;
      // w8996: a coordinator on agy that failed answers on Claude for now, the turn it failed in included, and the chat says so
      if (!aborted && this.agyRun) fellBack = this.agyFailed?.(this.info, msg);
      if (fellBack) this.store.append(this.info.id, { kind: 'system', text: fellBack });
    } finally {
      if (this.resumeClock?.q === q) this.resumeDone('ended');
      if (this.q === q) {
        // w5563: the transcript is sealed once the process has exited (final), or as it is when it has not after 30 s.
        void this.sealAtExit(this.sealGen);
        // w4067: the messages it took behind the turn it crashed in were never read; they go again in a new process.
        // w9304: after a lost conversation nothing goes again from here (a new process would resume nothing): the portal
        // sends its unanswered messages again behind a hand-off, or (the loop guard) the failure waits for a person.
        // w11193: the turn was only kept open for a message: it was never read, however the process ended.
        const neverRead = !!this.kept?.timer;
        if (neverRead && !this.abort?.signal.aborted) crashed ??= 'it exited';
        const unread = crashed === undefined ? [] : lost ? (this.unreadBehindCrash(true), []) : this.unreadBehindCrash(!!fellBack || neverRead);
        this.unkeep();
        // what came after its last call (tool results it had read) is in the conversation the next process resumes
        this.saveMeter();
        this.q = undefined;
        this.input = undefined;
        this.denyAllPending('session ended');
        this.compactFailed('the agent process ended first');
        this.keepMarksBriefly();
        this.events.emit('ended', this);
        if (unread.length) this.sendAgainAfterCrash(unread, crashed!, !!fellBack);
        // w5931: what was held for the turn it ended in goes to a new process, as it would have to this one.
        // w11193: unless their message sent again just now has the turn: it waits for that one's end.
        const theirs = unread.length > 0 && !!this.q && this.turnStarter?.from === 'human';
        if (this.held.length && !this.stoppedOnPurpose && !theirs) {
          this.info.turnOpenSince = undefined;
          this.flushHeld();
        }
      }
    }
  }

  /**
   * w4067: the messages a crashed process had taken but never answered, other than the one that opened its turn (that one
   * it was working on: the crash is reported, and its sender decides), each once. A message sent mid-turn waits inside
   * the CLI until the turn ends, so a crash loses it: w4048's brief, sent to worker 055030a2 the minute its Claude Code
   * exited with 0xC0000409, never reached the model, and the request showed active, then Stalled, for 3 h.
   */
  private unreadBehindCrash(withStarter = false): [string, Unanswered & { attachments?: DeliveredAttachment[]; images?: ImageInput[] }][] {
    // w8996: after an agy failure the turn it failed in goes again too, on Claude
    const starter = withStarter ? undefined : this.turnStarter?.uuid;
    const out = [...this.outstanding].filter(([uuid]) => uuid !== starter && !this.sentAgain.has(uuid));
    for (const [uuid] of out) this.outstanding.delete(uuid);
    return out;
  }

  /** Messages sent again after a crash (w4067), by their new uuid: sent again once, never twice. */
  private readonly sentAgain = new Set<string>();

  private sendAgainAfterCrash(unread: [string, Unanswered & { attachments?: DeliveredAttachment[]; images?: ImageInput[] }][], why: string, fellBack = false) {
    const note = fellBack
      ? `\n\n[FF Factory] This message reached you on Gemini (agy), which failed (${clip(why, 160)}) before it was answered: it is sent again, now on Claude (w8996). Check what you had already done for it before you repeat a step.`
      : `\n\n[FF Factory] This message reached you once before, just as your agent process ended (${clip(why, 160)}), and you never read it: it is sent again (w4067).`;
    // The crashed turn is over: the first message sent again opens a turn of its own (its sender, its budget, its cost).
    this.turnStarter = undefined;
    this.info.turnOpenSince = undefined;
    this.comingAgain = unread.map(([uuid]) => uuid);
    for (const [was, m] of unread) {
      const uuid = randomUUID();
      this.sentAgain.add(uuid);
      this.standIn(uuid, [was]);
      try {
        this.send(`${m.text}${note}`, m.from, uuid, m.images ?? [], m.requestedBy, m.attachments ?? [], !!m.relay);
      } catch (e) {
        this.store.append(this.info.id, { kind: 'error', text: `A message this agent had not read when its process ended could not be sent again: ${(e as Error).message}` });
        return;
      } finally {
        this.comingAgain = [];
      }
    }
    if (!fellBack) this.store.append(this.info.id, { kind: 'system', text: `${unread.length === 1 ? 'A message' : `${unread.length} messages`} sent while the turn that crashed was running ${unread.length === 1 ? 'was' : 'were'} never read: sent again in a new process (w4067).` });
  }

  private handle(m: SDKMessage) {
    const id = this.info.id;
    const subagents = (m.type === 'assistant' || m.type === 'stream_event') && !!m.parent_tool_use_id; // says nothing of the agent itself
    if (((m.type === 'assistant' || m.type === 'stream_event') && !subagents) || m.type === 'result' || (m.type === 'system' && m.subtype === 'session_state_changed' && m.state !== 'idle')) this.tookUp();
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          // a query that did not take our id (a test's fake agent): the seal follows the id it reports
          if (this.sealGen?.fresh && this.sealGen.sid !== m.session_id && !this.sealGen.hasher) this.sealGen.sid = m.session_id;
          const c = this.launchClock;
          if (c && !c.init) {
            c.init = true;
            console.log(`launch timing: ${this.info.kind} ${this.info.id}: Claude Code started ${secs(Date.now() - c.spawnedAt)} after its spawn (w5931)`);
          }
          // w11694: not the id it reports, which every later start would pass again (keptModel).
          this.update({ sdkSessionId: m.session_id, model: keptModel(this.liveModel, m.model), status: this.info.status === 'starting' ? 'running' : this.info.status });
        } else if (m.subtype === 'session_state_changed') {
          this.stateEvents = true;
          if (m.state === 'running') {
            // w11856: when a one-message-per-turn runtime (agyQuery) names the exact message it just started,
            // seat turnStarter from its harness-recorded origin so queued/interleaved turns never stick as harness turns.
            const u = (m as { user_message_uuid?: string }).user_message_uuid;
            if (u && !this.compactUuids.has(u)) {
              const meta = this.outstanding.get(u) ?? this.sentFrom.get(u);
              if (meta) {
                const same = this.turnStarter?.uuid === u;
                this.turnStarter = { uuid: u, from: meta.from };
                if (!same) this.relayedInTurn = false;
              }
            }
            this.update({ status: 'running', ...(u && !this.compactUuids.has(u) && !this.info.turnOpenSince ? { turnOpenSince: new Date().toISOString() } : {}) });
          }
          else if (m.state === 'requires_action') this.update({ status: 'waiting_permission' });
          else if (m.state === 'idle') {
            this.turnIdle();
          }
        } else if (m.subtype === 'status') {
          // A /compact (w518): Claude Code says whether it failed.
          if (m.compact_result === 'failed') this.compactFailed(m.compact_error || 'Claude Code gave no reason');
        } else if (m.subtype === 'compact_boundary') {
          const meta = m.compact_metadata;
          this.meter.summary(meta.post_tokens ?? 0);
          if (meta.trigger === 'manual' && this.compacting) {
            const c = this.compacting;
            this.compacting = undefined;
            // What the turn's end says when nothing else was asked meanwhile (the notification); the transcript line
            // follows once the context after it is measured. An automatic one keeps the last reply's text (w535).
            if (!c.auto) this.lastTurnText = `Compacted the conversation (the context was ${tokens(meta.pre_tokens)}).`;
            const turns = this.info.turns;
            // Until it is measured, the context is at least the summary (w535): the automatic trigger must not read the old size.
            this.info.contextTokens = meta.post_tokens;
            const { summary } = meta as { summary?: string }; // agyQuery's
            this.events.emit('compactEnd', this, { ok: true, auto: !!c.auto, ...(summary ? { summary } : {}) } satisfies CompactEnd);
            const q = this.q;
            void (q ? this.contextNow(q) : Promise.resolve(undefined)).then((after) => {
              this.store.append(id, { kind: 'system', text: compactedLine(meta.pre_tokens, after, meta.post_tokens, meta.duration_ms ?? Date.now() - c.at, c.auto) });
              const record = { at: new Date().toISOString(), trigger: c.auto?.trigger ?? 'person', before: meta.pre_tokens, ...(after ? { after: after.total } : {}), turns } as const;
              // A call answered meanwhile has measured the context since; this measurement is the older one then.
              const measured = after && this.info.contextTokens === meta.post_tokens ? { contextTokens: after.total } : {};
              this.update({ lastCompaction: record, ...measured, ...(this.info.statusDetail === COMPACTING ? { statusDetail: undefined } : {}) });
            });
          } else if (meta.trigger === 'auto') {
            this.store.append(id, { kind: 'system', text: `Claude Code compacted this conversation by itself: the context was ${tokens(meta.pre_tokens)}.` });
            this.info.contextTokens = meta.post_tokens;
            this.update({ lastCompaction: { at: new Date().toISOString(), trigger: 'claude', before: meta.pre_tokens, turns: this.info.turns } });
          }
        } else if (m.subtype === 'background_tasks_changed') {
          const jobs = m.tasks.filter((t) => !t.ambient);
          this.backgroundTasks = jobs.length;
          // What each job is, as the agent described it (w509): what a Waiting agent waits on.
          const named = jobs.slice(0, 5).map((t) => ({ type: String(t.task_type ?? '').slice(0, 30), description: String(t.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 100) }));
          this.update({ statusDetail: this.backgroundTasks ? `${this.backgroundTasks} background task(s)` : undefined, backgroundTasks: this.backgroundTasks || undefined, backgroundJobs: named.length ? named : undefined });
        }
        return;
      case 'stream_event': {
        if (m.parent_tool_use_id) return;
        const ev = m.event;
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          emit({ type: 'delta', sessionId: id, text: ev.delta.text });
          this.store.noteActivity?.(id);
        }
        // The call's real output count: its assistant messages came with message_start's (w1469, ContextMeter.output).
        else if (ev.type === 'message_delta') this.meter.output(ev.usage?.output_tokens ?? 0);
        return;
      }
      case 'assistant': {
        const sub = m.parent_tool_use_id;
        // The context the next call reads (w535): this call's input, cached or not, and its output. Kept in memory here;
        // the next update (the turn's end at the latest) saves it.
        const u = sub ? undefined : (m.message as { usage?: { input_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; output_tokens?: number; cache_creation?: { ephemeral_5m_input_tokens?: number } | null } }).usage;
        if (u) {
          const n = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
          if (n > 0) this.info.contextTokens = n;
          // The model call this message belongs to (a message's content blocks arrive as separate messages with one id).
          // The model that answered (w1358), for the conversation header: not the configured one, which a switch leaves behind.
          if (isRealModelId(m.message.model) && m.message.model !== this.info.activeModel) this.update({ activeModel: m.message.model });
          const mid = (m.message as { id?: string }).id;
          if (mid) {
            this.feedCli();
            this.meter.call({ id: mid, model: m.message.model, in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, cr: u.cache_read_input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0, cw5: u.cache_creation?.ephemeral_5m_input_tokens ?? 0 });
            if (mid !== this.meterSavedAt) this.saveMeter(mid);
          }
        }
        // w11755: the new side has the hand-off and works from it: its conversation is the chat's from here on.
        if (!sub && this.info.handOff && !m.error && (this.agyRun || isRealModelId(m.message.model))) this.update({ handOff: undefined });
        // A coordinator's turn is counted by call, subagents' too (w2007); the stop comes once this message is recorded.
        const over = this.info.kind === 'orchestrator' ? this.countCall((m.message as { id?: string }).id, (m.message as { usage?: CallUsage }).usage) : undefined;
        for (const b of m.message.content) {
          if (!sub) {
            if (b.type === 'text') this.meter.addAssistant(b.text.length);
            else if (b.type === 'thinking') this.meter.addAssistant(b.thinking.length);
            else if (b.type === 'tool_use') this.meter.addToolUse(b.id, b.name, b.input, JSON.stringify(b.input ?? {}).length);
          }
          if (b.type === 'text' && !sub && b.text.trim()) {
            this.lastSaid = b.text;
            this.store.append(id, { kind: 'assistant', text: b.text });
            const c = this.launchClock;
            if (c && !c.text) {
              c.text = true;
              console.log(`launch timing: ${this.info.kind} ${id}: first reply text to the page ${secs(Date.now() - c.spawnedAt)} after its spawn, ${secs(Date.now() - c.askedAt)} after it was asked for (w5931)`);
            }
          }
          else if (b.type === 'thinking' && !sub && b.thinking.trim()) this.store.append(id, { kind: 'thinking', text: b.thinking });
          else if (b.type === 'tool_use') this.store.append(id, { kind: 'tool_use', toolUseId: b.id, name: b.name, input: b.input, parentToolUseId: sub });
        }
        if (m.error) this.store.append(id, { kind: 'error', text: `assistant error: ${m.error}` });
        if (over) this.stopOverBudget(over);
        return;
      }
      case 'user': {
        const content = m.message.content;
        if (!Array.isArray(content)) return;
        for (const b of content) {
          if (b.type === 'tool_result') {
            const images = this.keepImages(b.content);
            // A subagent's own tool results never reach this context; its final answer comes as the Agent tool's result.
            if (!m.parent_tool_use_id) this.meter.addToolResult(b.tool_use_id, textOf(b.content).length, Array.isArray(b.content) ? b.content.filter((x) => x && typeof x === 'object' && (x as { type?: string }).type === 'image').length : 0, { text: textOf(b.content), isError: !!b.is_error });
            this.store.append(id, { kind: 'tool_result', toolUseId: b.tool_use_id, isError: !!b.is_error, text: clip(textOf(b.content), MAX_TOOL_RESULT), ...(images.length ? { images } : {}) });
          }
        }
        // w9038: a coordinator on agy has no compaction of its own inside a turn; at each tool boundary the AutoCompactor
        // may stop the turn at the hard limit and compact (SessionHandle.stopToCompact).
        if (!m.parent_tool_use_id && this.agyRun && this.info.kind === 'orchestrator' && this.info.turnOpenSince && !this.compacting && content.some((b) => b.type === 'tool_result')) this.events.emit('toolBoundary', this);
        return;
      }
      case 'rate_limit_event':
        // Plan usage moved; server/usage.ts refetches the numbers.
        this.events.emit('rateLimit', this, m.rate_limit_info);
        return;
      case 'result': {
        const total = m.total_cost_usd ?? 0;
        // A process's first result: did the CLI continue from its saved total, or begin again from zero (w859, w1161)?
        let restarted = false;
        if (this.firstResult) {
          // w9202: agy's running total is its own (always $0 today); Claude's must not be measured against it
          const first = this.agyRun ? firstResultBase(this.info.costUsd, this.info.agySdkCostUsd ?? 0, total) : firstResultBase(this.info.costUsd, this.info.sdkCostUsd, total, this.carriedFirst(m, total));
          this.costBase = first.base;
          restarted = first.restarted;
        }
        this.firstResult = false;
        const answered = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
        this.resultSinceIdle = true;
        if (answered.length) this.listsAnswers = true;
        // A /compact's own result (w518) is no turn: its cost counts, but it leaves no reply and keeps the last report.
        if (answered.length && answered.every((u) => this.compactUuids.has(u))) {
          for (const u of answered) this.compactUuids.delete(u);
          if (m.subtype !== 'success' || m.is_error) this.compactFailed(m.subtype === 'success' ? m.result || 'an error result' : m.subtype);
          // Its cost is in the SDK's cumulative totals, so the next turn's result carries it (w859): no line of its own.
          this.update({ costUsd: this.costBase + total, ...this.sdkTotal(total) });
          if (!this.stateEvents) {
            this.update({ status: this.pending.size ? 'waiting_permission' : 'idle', turnOpenSince: undefined });
            this.emitTurnEnd(this.lastTurnText);
          }
          return;
        }
        for (const u of answered) this.compactUuids.delete(u);
        if (this.launchClock) {
          const c = this.launchClock;
          this.launchClock = undefined;
          console.log(`launch timing: ${this.info.kind} ${id}: first turn ended ${secs(Date.now() - c.spawnedAt)} after its spawn, ${secs(Date.now() - c.askedAt)} after it was asked for (w5931)`);
        }
        // A message queued behind this one is a turn of its own in the same CLI turn (w2007): its budget starts here.
        this.resetTurnBudget();
        // w11728: agy's failed turn says why (agyQuery's _agyStop: the last guard refusal), on the same line, so no words in it
        // read as a report's own DONE or still-open line.
        const why = (m as { _agyStop?: string })._agyStop;
        const text = m.subtype === 'success' ? m.result : `stopped: ${m.subtype}${why ? `: ${why.replace(/\s+/g, ' ').trim()}` : ''}`;
        // w11193: the turn was kept open for a message and this result passed it over: it was read before, or never will be.
        // A result that names none is a turn the CLI started itself (a background task's): the messages still wait.
        const passed = answered.length && this.kept && !answered.includes(this.kept.uuid) ? [this.kept.uuid] : [];
        if (answered.length) this.unkeep();
        // An error that names none may be the end of any of them: the idle after it clears them all, as it did before w11193.
        this.resultSinceIdle = answered.length > 0 || (m.subtype === 'success' && !m.is_error);
        // Until then a harness message behind a click whose turn it may have ended is not read as the person's.
        const behind = this.kept && !this.resultSinceIdle ? [...this.outstanding].find(([, x]) => x.from !== 'human') : undefined;
        if (behind) this.turnStarter = { uuid: behind[0], from: behind[1].from };
        for (const u of [...answered, ...passed]) this.outstanding.delete(u);
        for (const u of answered) this.sentFrom.delete(u);
        // The CLI goes on with a message that waited behind the one that started this turn: the next turn is that
        // message's (a [worker update] queued behind a person's message starts a turn of the harness's, w607).
        if (this.turnStarter && [...answered, ...passed].includes(this.turnStarter.uuid)) this.seatNext();
        const ok = m.subtype === 'success' && !m.is_error;
        const settles = ok && !this.info.handOff ? (this.info.handOffOpen ?? []) : [];
        if (settles.length) this.info.handOffOpen = undefined;
        this.store.append(id, {
          kind: 'result',
          ok,
          text: clip(text, 2000),
          costUsd: total,
          turns: m.num_turns,
          durationMs: m.duration_ms,
          answers: m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : undefined),
          ...(settles.length ? { settles } : {}),
          usage: { ...this.turnUsage(m), ...(restarted ? { restarted: true } : {}) },
        });
        this.lastTurnText = text;
        const spent = this.costBase + total;
        this.update({ turns: this.info.turns + 1, costUsd: spent, ...this.sdkTotal(total), lastResult: reportClip(text), lastResultOk: m.subtype === 'success' && !m.is_error, lastResultAt: new Date().toISOString(), lastTurnCostUsd: Math.max(0, spent - this.costAtTurnOpen) });
        this.events.emit('result', this, m.subtype);
        if (!this.stateEvents) {
          // Older CLI without state events: best effort from the result itself.
          const queued = (m as { queued_turn_count?: number }).queued_turn_count ?? 0;
          if (!queued) this.clearOutstanding();
          this.update({ status: queued > 0 ? 'running' : this.pending.size ? 'waiting_permission' : 'idle', ...(queued > 0 ? {} : { turnOpenSince: undefined }) });
          this.emitTurnEnd(text);
          if (!queued) this.flushHeld();
        }
        return;
      }
      default:
        return;
    }
  }

  /** A first result whose totals are the CLI's older saved ones, the whole running total (w2007): its read tokens dwarf the turn's own. */
  private carriedFirst(m: Extract<SDKMessage, { type: 'result' }>, total: number): boolean {
    const u = this.turnUsage(m, false);
    if (!u.cum || !u.main) return false;
    const read = Object.values(u.cum).reduce((x, c) => x + c.in + c.cr + c.cw, 0);
    return carriedTotals(read, u.main.in + u.main.cr + u.main.cw, total, this.info.sdkCostUsd ?? 0);
  }

  /** A new turn's budget starts from nothing (w2007): when a message opens it, and at each result that ends one. */
  private resetTurnBudget() {
    this.turnCalls.clear();
    this.turnTokensRead = 0;
    this.turnOverBudget = false;
  }

  /**
   * Count one model call of a coordinator's turn (w2007); the cap it passed, when this call is the one that passes it, once
   * per turn. A message with an id counted already (another content block of the same call) adds nothing.
   */
  private countCall(mid: string | undefined, u: CallUsage | undefined): 'calls' | 'tokens' | undefined {
    if (!mid || this.turnOverBudget || this.turnCalls.has(mid)) return undefined;
    this.turnCalls.add(mid);
    this.turnTokensRead += (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
    return this.turnCalls.size > COORD_TURN_MAX_CALLS ? 'calls' : this.turnTokensRead > COORD_TURN_MAX_TOKENS_READ ? 'tokens' : undefined;
  }

  /**
   * The turn passed its budget (w2007): say so in the transcript, tell Orchestrators ('turnBudget', which files the request
   * and notifies the person), and stop the turn with the interrupt a person's stop button uses. That interrupt marks the
   * session stopped on purpose, so no restart resumes it and nothing re-sends the message; only a new message starts a turn.
   */
  private stopOverBudget(cap: 'calls' | 'tokens') {
    this.turnOverBudget = true;
    const calls = this.turnCalls.size;
    const tokensRead = this.turnTokensRead;
    this.store.append(this.info.id, { kind: 'error', text: `FF Factory stopped this turn: it made ${calls} model calls and read ${tokens(tokensRead)}, over the per-turn budget (${COORD_TURN_MAX_CALLS} calls / ${COORD_TURN_MAX_TOKENS_READ / 1_000_000}M tokens, w2007).` });
    // The message that started the turn is still outstanding: interrupt() below clears it after this handler has run.
    const first = this.turnStarter ? this.outstanding.get(this.turnStarter.uuid) : undefined;
    this.events.emit('turnBudget', this, { calls, tokensRead, cap, since: this.info.turnOpenSince, ...(first ? { starter: { from: first.from, text: first.text } } : {}) } satisfies TurnBudgetHit);
    this.interrupt().catch((e) => console.warn(`sessions: the budget stop of ${this.info.id} failed: ${(e as Error).message}`));
  }

  /**
   * w9038: stop this turn at a tool boundary to compact (the AutoCompactor, at the hard limit on agy, which compacts only
   * between turns). Like a person's stop, but no stop on purpose: `then` runs once the turn is closed (it starts the
   * compaction and queues the turn's continuation behind it), before the harness messages held for the turn go, and is
   * handed the message that started the turn. False, and nothing done, when no turn is open or it compacts already.
   */
  stopToCompact(why: string, then: (starter: { from: 'human' | 'orchestrator' | 'system'; text: string; uuid?: string; requestedBy?: Requester }) => void): boolean {
    if (!this.q || !this.info.turnOpenSince || this.compacting) return false;
    const starter = this.turnStarter?.uuid;
    const first = starter ? this.outstanding.get(starter) : undefined;
    this.denyAllPending('stopped to compact');
    this.q.interrupt().catch((e) => console.warn(`sessions: the compaction stop of ${this.info.id} failed: ${(e as Error).message}`));
    this.clearDeliveredOutstanding();
    this.store.append(this.info.id, { kind: 'system', text: `FF Factory stopped this turn ${why} to compact the conversation; it goes on after the compaction (w9038).` });
    this.update({ status: 'idle', turnOpenSince: undefined });
    try {
      then({ from: first?.from ?? 'system', text: first?.text ?? '', ...(first ? { uuid: starter } : {}), ...(first?.requestedBy ? { requestedBy: first.requestedBy } : {}) });
    } finally {
      this.store.flushSoon?.();
      this.flushHeld();
    }
    return true;
  }

  /**
   * What this turn cost, from Claude Code's own numbers (w859): the SDK's cumulative per-model totals at its end (the portal
   * takes the difference against the last it saw), the main loop's own usage for this turn, and the context meter's reading.
   */
  /** w9202: the running total a result reported, kept for the engine that reported it (a session switches between Claude and agy). */
  private sdkTotal(total: number): Pick<SessionInfo, 'sdkCostUsd' | 'agySdkCostUsd'> {
    return this.agyRun ? { agySdkCostUsd: total } : { sdkCostUsd: total };
  }

  private turnUsage(m: Extract<SDKMessage, { type: 'result' }>, drain = true): TurnUsage {
    const cum: Cumulative = {};
    for (const [model, u] of Object.entries(m.modelUsage ?? {})) {
      if (!u) continue;
      cum[model] = { in: u.inputTokens ?? 0, out: u.outputTokens ?? 0, cr: u.cacheReadInputTokens ?? 0, cw: u.cacheCreationInputTokens ?? 0, usd: u.costUSD ?? 0 };
    }
    const u = m.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | undefined;
    const raw = m as unknown as { _agyUsageSource?: 'measured' | 'estimated'; _agyCalls?: number; _agyCtxEnd?: number };
    const acct = this.info.ranAs ?? (this.info.account ? `account ${this.info.account}` : undefined);
    return {
      ...(Object.keys(cum).length ? { cum } : {}),
      ...(u ? { main: { in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, cr: u.cache_read_input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0 } } : {}),
      ...(drain ? { meter: this.drainMeter() } : {}),
      ...(raw._agyUsageSource ? { agySource: raw._agyUsageSource } : {}),
      ...(typeof raw._agyCalls === 'number' ? { agyCalls: raw._agyCalls } : {}),
      ...(typeof raw._agyCtxEnd === 'number' ? { agyCtxEnd: raw._agyCtxEnd } : {}),
      ...(acct ? { account: acct } : {}),
      // w2653: what this process ran the turn on, for the per-session record (server/spend.ts).
      run: { ...((this.liveModel ?? this.info.model) ? { model: this.liveModel ?? this.info.model } : {}), ...(this.liveEffort ? { effort: this.liveEffort } : {}) },
    };
  }

  /**
   * The tally a new process resumes the conversation from: the one the process before saved (w1484), or, when there is none or its
   * base was never measured (the carried resumes before w1556: w1510's base sat at 2% and its unitemised at 37%), the conversation
   * rebuilt from Claude Code's transcript (w1556). A meter that already holds the conversation keeps its own (resume ignores it).
   */
  private async resumeState(sid: string, file: string | undefined): Promise<MeterState | undefined> {
    if (this.meter.started) return undefined;
    const saved = await this.store.meters?.load(sid);
    if (saved && !saved.baseCarried && (saved.base ?? 0) >= MIN_BASE) return saved;
    return (await rebuildMeterAsync(file)) ?? saved;
  }

  /**
   * A resumed conversation's process (w3855). What reads its transcript (the tool refresh, w2626; the tally rebuilt, w1556) and the
   * spawn ran inside start(), in whatever task sent the message: on 2026-11-09 one daemon's turn end, right after a portal restart,
   * started every person's orchestrator in one task and the event loop stood 3.7 s (15:11:04 UTC; m5, biscuit and lothdesktop
   * dropped). Now start() does its bookkeeping at once and this launches the process after the event loop has run: one launch at a
   * time (launchTurn), the files read by the thread pool. The session is running from start() on (`this.q` answers for the process
   * to come, lazyQuery); its messages queue in its input as before, a model chosen meanwhile is the one it starts on, and a stop
   * meanwhile launches nothing.
   */
  private launchResumed(sid: string, options: Options): Query {
    const input = this.input!;
    const abort = this.abort!;
    const cli = this.cli!;
    const launching = { userChars: [] as number[] };
    this.launching = launching;
    let me: Query | undefined;
    const gone = () => abort.signal.aborted || this.q !== me;
    const clock: ResumeClock = { asked: Date.now(), marks: [] };
    if (this.resumeClock) this.resumeDone('replaced');
    this.resumeClock = clock;
    unanswered.add(clock);
    const mark = (what: string) => clock.marks.push([what, Date.now()]);
    const askedAt = clock.asked;
    const launched = launchTurn(async (w) => {
      const t: string[] = [`waited ${secs(w.waitedMs)} to launch behind ${w.ahead}`];
      let step = Date.now();
      const lap = () => {
        const now = Date.now();
        const ms = now - step;
        step = now;
        return secs(ms);
      };
      try {
        mark('its turn to launch');
        if (gone()) return undefined;
        let file = cliTranscriptPath(cli.cwd, sid, cli.env);
        if (!file || !(await fileBytes(file))) {
          // w11567: its last process ran on the person's ~/.claude, which this one does not read
          try {
            const brought = await bringTranscript(process.env[LEGACY_VAR], cli.env, cli.cwd, sid);
            if (brought) console.log(`session ${this.info.id}: its transcript was copied from ${process.env[LEGACY_VAR]} to ${brought}, where this process reads it (w11567)`);
            file = brought ?? file;
          } catch (e) {
            console.warn(`session ${this.info.id}: its transcript in ${process.env[LEGACY_VAR]} could not be copied to its Claude Code folder (${(e as Error).message}) (w11567)`);
          }
        }
        // w5563: a transcript changed outside its process since it was sealed is not resumed: a fresh conversation starts.
        const gen = this.sealGen;
        const seals = this.store.seals;
        const seal = await seals?.load(sid);
        clock.bytes = file ? await fileBytes(file) : undefined;
        let check = !seals || !gen ? undefined : file ? await checkSeal(file, seal) : seal ? { ok: false as const, why: 'its transcript is gone' } : undefined;
        t.push(`seal ${lap()}${check?.ok ? ` (${mb(check.hasher.size)})` : ''}`);
        mark('seal checked');
        if (gone()) return undefined;
        if (check && !check.ok && gen) return this.startOver(gen, file, check.why, input, options, launching);
        if (check?.ok && gen) {
          gen.hasher = check.hasher;
          if (check.tail > 0) this.store.append(this.info.id, { kind: 'system', text: `Its transcript has ${check.tail} bytes past its last seal, written after its last turn ended while its host was gone; it resumes with them (w5563).` });
        }
        // w11540: Claude Code reads the whole transcript into memory; what lies before its last compactions is moved out first.
        if (check?.ok && gen && seals && file && check.hasher.size >= trimFrom.bytes) {
          const cut = await this.trimBeforeResume(file, sid, check, gen, gone);
          t.push(`cut ${lap()} (${typeof cut === 'string' ? `no: ${cut}` : `to ${mb(cut.hasher.size)}`})`);
          mark('transcript cut');
          if (typeof cut !== 'string') check = cut;
          if (gone()) return undefined;
        }
        // w2626: ToolSearch shows this process's own tools as they are now, not as the conversation first loaded them.
        const wrote: { first?: number } = {};
        const fresh = await refreshKeptToolsAsync(file, sdkToolsNow(options.mcpServers), gone, wrote);
        t.push(`tools ${lap()} (${fresh.length} changed${wrote.first !== undefined ? `, first rewrite at ${mb(wrote.first)}` : ''})`);
        mark('tools refreshed');
        if (gone()) return undefined;
        if (fresh.length > 0) this.store.append(this.info.id, { kind: 'system', text: `Tool schemas changed since this conversation loaded them; it sees them as they are now: ${fresh.join(', ')} (w2626).` });
        // our own same-length rewrite: the hash goes on from the file as it is now, hashed again from the checkpoint before it (w5931)
        if (wrote.first !== undefined && file && gen?.hasher) {
          const again = check?.ok ? await rehashFrom(file, check.checkpoints, wrote.first) : undefined;
          gen.hasher = again?.hasher;
          // w5888: sealed as rewritten at once, so a check from here on passes even if no turn ends to seal it
          if (again) await this.sealNow(gen, false);
          t.push(`re-hash ${lap()} (${again ? mb(again.hashedBytes) : 'failed'})`);
          mark('re-hashed');
        }
        if (file) cli.tail = new CliTranscriptTail(file, false);
        cli.written.bytes = (file && (await fileBytes(file))) || 0;
        const state = await this.resumeState(sid, file);
        t.push(`meter ${lap()}`);
        mark('tally read');
        if (gone()) return undefined;
        this.meter.resume(state);
        this.launched(launching);
        const spawnedAt = Date.now();
        this.launchClock = { spawnedAt, askedAt };
        console.log(`launch timing: ${this.info.kind} ${this.info.id} (${clip(this.info.title, 60)}): ${t.join(', ')}; spawned ${secs(spawnedAt - askedAt)} after it was asked for (w5931)`);
        const q = runQuery({ prompt: input, options: { ...options, model: this.liveModel ?? options.model } });
        mark('Claude Code started');
        return q;
      } finally {
        this.launched(launching);
      }
    }, () => this.info.kind === 'orchestrator' && [...this.outstanding.values()].some((u) => u.from === 'human'));
    // a launch given up or failed answers nothing: what waits for the resumes does not wait for it
    void launched.then(
      (q) => (q ? undefined : this.resumeDone('given up', clock)),
      () => this.resumeDone('failed', clock),
    );
    me = lazyQuery(launched);
    clock.q = me;
    return me;
  }

  /**
   * w11540: a very large transcript is cut to its last compactions before Claude Code reads it (server/transcriptTrim.ts), and
   * `gen` hashes on from the cut file. A string says why it resumes whole, which it always may.
   */
  private async trimBeforeResume(file: string, sid: string, check: SealCheck & { ok: true }, gen: SealGen, gone: () => boolean): Promise<(SealCheck & { ok: true }) | string> {
    const seals = this.store.seals!;
    let sealed: TranscriptSeal | undefined;
    const size = check.hasher.size;
    try {
      // the whole file as it was just checked, its tail included
      const whole = await check.hasher.seal(false);
      if (!whole || whole.size !== size) return 'it changed since it was checked';
      const r = await trimTranscript(
        file,
        size,
        async (to, sha256) => {
          const next: TranscriptSeal = { v: 1, size: to, sha256, at: new Date().toISOString(), final: false, was: { size, sha256: whole.sha256 } };
          if (!(await seals.save(sid, next))) throw new Error('its seal could not be saved');
          sealed = next;
        },
        { gone },
      );
      if (typeof r !== 'string') {
        const again = await checkSeal(file, sealed);
        // the cut file is in place and sealed: if it cannot be read now, the next launch checks it again
        if (!again.ok) throw new Error(again.why);
        gen.hasher = again.hasher;
        this.store.append(this.info.id, {
          kind: 'system',
          text: `Claude Code's own record of this conversation was ${mb(r.from)}, which it reads into memory to go on; it is cut to its last two compactions (${mb(r.to)}), which hold all it sends to the model. The whole record is kept for ${WHOLE_DAYS} days at ${r.whole} (w11540).`,
        });
        return again;
      }
      console.log(`transcript cut: session ${this.info.id}: ${file} (${mb(size)}) resumes whole: ${r} (w11540)`);
      if (sealed) await seals.save(sid, whole);
      return r;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      console.warn(`transcript cut: session ${this.info.id}: ${file} (${mb(size)}) was not cut: ${why} (w11540)`);
      return why;
    }
  }

  /**
   * w5563: the transcript failed its seal. The conversation is not resumed: the process starts a fresh one, told why in its
   * first message, and the file stays where it is for a look. The ledger's transcript says so as an error.
   */
  private startOver(gen: SealGen, file: string | undefined, why: string, input: InputQueue, options: Options, launching: { userChars: number[] }): Query {
    const old = gen.sid;
    gen.sid = randomUUID();
    gen.fresh = true;
    gen.hasher = undefined;
    this.store.append(this.info.id, {
      kind: 'error',
      text: `Claude Code's transcript of this conversation (${old}${file ? `, ${file}` : ''}) was not resumed: ${why}. A fresh conversation starts (${gen.sid}); the file is kept as it is (w5563, docs/transcript-seal.md).`,
    });
    console.warn(`transcript seal: session ${this.info.id} conversation ${old} not resumed: ${why}`);
    if (this.cli) {
      this.cli.fromStart = true;
      this.cli.tail = undefined;
      this.cli.misses = 0;
    }
    this.update({ sdkSessionId: undefined });
    const note = SEAL_REFUSED_NOTE(why);
    if (!input.prefix(note)) input.push(note, randomUUID());
    this.launched(launching);
    const { resume: _resume, ...rest } = options;
    return runQuery({ prompt: input, options: { ...rest, sessionId: gen.sid, model: this.liveModel ?? options.model } });
  }

  /** w5563: seals this process's transcript as it is now, `final` once the process has exited. */
  private async sealNow(gen: SealGen | undefined, final: boolean) {
    const seals = this.store.seals;
    if (!gen || !seals) return;
    if (!gen.hasher) {
      // a resumed conversation's hasher comes from its seal's check; a new one's file appears with its first message
      if (!gen.fresh) return;
      const file = cliTranscriptPath(gen.cwd, gen.sid, gen.env);
      if (!file) return;
      gen.hasher = new TranscriptHasher(file);
    }
    const seal = await gen.hasher.seal(final);
    // a newer process of the conversation seals it from here on
    if (seal && this.sealGen === gen) void seals.save(gen.sid, seal);
  }

  private async sealAtExit(gen: SealGen | undefined) {
    if (!gen || !this.store.seals) return;
    const exited = gen.pid !== undefined && (await pidGone(gen.pid));
    await this.sealNow(gen, exited);
  }

  /**
   * w5888: a resumed process answered (or ended, or was given up): one line with where its launch's time went, from the ask
   * (start()) through each step to now. Nothing else reads it; it is how a deploy's resumes are measured.
   */
  private resumeDone(how: string, clock = this.resumeClock) {
    if (!clock || clock.done) return;
    clock.done = true;
    if (this.resumeClock === clock) this.resumeClock = undefined;
    resumeAnswered(clock);
    // only a log line: it never throws into consume(), and stays one line (clip() would add a line for a long title)
    try {
      const now = Date.now();
      let at = clock.asked;
      const steps = clock.marks.map(([what, t]) => {
        const s = `${what} +${((t - at) / 1000).toFixed(1)} s`;
        at = t;
        return s;
      });
      steps.push(`${how} +${((now - at) / 1000).toFixed(1)} s`);
      const size = clock.bytes === undefined ? '' : `; transcript ${(clock.bytes / 1048576).toFixed(1)} MB`;
      const title = String(this.info.title ?? '').replace(/\s+/g, ' ').slice(0, 60);
      console.log(`resume ${this.info.id} (${title}): ${how} ${((now - clock.asked) / 1000).toFixed(1)} s after it was asked (${steps.join(', ')}${size}) (w5888)`);
    } catch {
      // the timing is lost, nothing else
    }
  }

  /** The launch is over (or given up): the messages sent meanwhile go into the tally, in their order. */
  private launched(launching: { userChars: number[] }) {
    if (this.launching === launching) this.launching = undefined;
    for (const n of launching.userChars.splice(0)) this.meter.addUser(n);
  }

  /** What Claude Code appended to its transcript since the last call, to the meter (w1556): before each model call. */
  private feedCli() {
    const c = this.cli;
    const sid = this.info.sdkSessionId;
    if (!c || !sid) return;
    if (!c.tail) {
      // a new conversation's transcript is written with its first message; three calls without it: another layout, give up
      if (c.misses >= 3) return;
      const file = cliTranscriptPath(c.cwd, sid, c.env);
      if (!file) {
        c.misses++;
        return;
      }
      c.tail = new CliTranscriptTail(file, c.fromStart);
    }
    c.tail.feed(this.meter);
  }

  /** The turn's context reading; what the meter holds then is saved for the next process (w1484). */
  private drainMeter() {
    const t = this.meter.drain();
    this.saveMeter();
    return t;
  }

  /** Save the meter's tally of this conversation (w1484): after each model call, each turn and the process's end. */
  private saveMeter(call?: string) {
    const c = this.info.sdkSessionId;
    if (!c || !this.store.meters) return;
    this.meterSavedAt = call ?? this.meterSavedAt;
    this.store.meters.save(c, this.meter.snapshot());
  }

  /**
   * w11567: a worker whose Claude Code could not write its transcript ran on as if nothing were wrong, and its conversation was
   * lost at its next stop. Every turn adds lines to the file, so two turns in a row that end with it missing, empty or
   * unchanged are said once, in the session and the log, while the conversation can still be handed on.
   */
  private async checkWritten() {
    const c = this.cli;
    const sid = this.info.sdkSessionId;
    if (!c || !sid || c.written.told) return;
    const file = cliTranscriptPath(c.cwd, sid, c.env);
    const bytes = (file && (await fileBytes(file))) || 0;
    const w = c.written;
    if (bytes !== w.bytes) {
      w.bytes = bytes;
      w.stale = 0;
      return;
    }
    if (++w.stale < 2 || w.told || this.cli !== c) return;
    w.told = true;
    const text = transcriptUnwrittenNote(file ?? cliProjectsDir(c.env), bytes);
    console.warn(`session ${this.info.id} (${clip(this.info.title, 60)}): ${text}`);
    this.store.append(this.info.id, { kind: 'system', text });
  }

  /** The turn ended: 'turnEnd' with its text, and whose compaction it was when it was one (w535). */
  private emitTurnEnd(text: string, again = false) {
    void this.sealNow(this.sealGen, false);
    if (!again && !this.compactTurn) void this.checkWritten();
    const meta: TurnEndMeta = this.compactTurn ? { compaction: this.compactTurn } : again ? { again } : {};
    this.compactTurn = undefined;
    this.events.emit('turnEnd', this, text, meta);
  }

  /** Keep the images in a tool result (a screenshot, a Read of a PNG) so the transcript can show them. */
  private keepImages(content: unknown): ImageRef[] {
    if (!Array.isArray(content)) return [];
    const out: ImageRef[] = [];
    for (const b of content) {
      const src = b && typeof b === 'object' && (b as { type?: unknown }).type === 'image' ? (b as { source?: { type?: string; media_type?: string; data?: string } }).source : undefined;
      if (src?.type !== 'base64' || !src.data || !src.media_type || src.data.length > 14_000_000 || out.length >= 8) continue;
      try {
        out.push({ id: this.store.saveImage(this.info.id, src.media_type, src.data), mediaType: src.media_type });
      } catch {
        // an image type we do not keep; the text still says [image]
      }
    }
    return out;
  }

  /** This session's own temp folder (TMPDIR of its process), when it is one of ours (`ffa-<session>`). */
  private tempDir?: string;
  /** The folder its process runs in: a worker's sandbox (w5148: a delete inside it, after its own `cd`, is answered). */
  private cwd?: string;

  /**
   * A worker's clean-up of its own temp folder is answered here, not by a person (w913, lothsahn: "Random clean up commands
   * take a lot of approvals"): a plain rm / Remove-Item whose every path is inside `$TMPDIR` (or a save copy named with this
   * session's tag) is allowed. Anything else, or anything this cannot judge, is asked as before (server/tempDelete.ts).
   *
   * In bypass mode Claude Code still asks about a delete its dangerous-rm check flags, inside a longer command too (w1097: a
   * test leg's function, retry loop, settings copy and `rm -rf` of its own output folders). When that check is the reason
   * it gives, the delete is the whole question (the rest of the command runs unasked in bypass mode), so the session answers
   * it when every delete in the command is one of those (tempDeletesWithin). In any other mode, or for any other reason, a
   * person is asked.
   *
   * w5148 (lothsahn: "I just got a bash request. Figure out why I get those and how to cut them down 90%") adds deletes inside
   * the session's sandbox after its own `cd`, commands that only read when Claude Code's check could not finish, and a refusal
   * of a command bash cannot parse: server/selfAnswer.ts, replayed against the 21 counted questions in its test.
   */
  private ownAnswer(toolName: string, input: Record<string, unknown>, why?: string): SelfAnswer {
    return selfAnswer({ toolName, input, why, permissionMode: this.info.permissionMode, tempDir: this.tempDir, cwd: this.cwd });
  }

  private askPermission(toolName: string, input: Record<string, unknown>, signal: AbortSignal, blockedPath?: string, decisionReason?: string, agentId?: string): Promise<PermissionResult> {
    const own = this.ownAnswer(toolName, input, decisionReason);
    if (own.ok) {
      // A line in the transcript, so a count of the questions sees what the session answered and why (w5148).
      if (own.route !== 'temp-delete') this.store.append(this.info.id, { kind: 'system', text: `Answered Claude Code's question about ${toolName} itself (${own.route}; w5148): ${(decisionReason ?? '').slice(0, 200)}` });
      if (own.route === 'refuse-unparsed') return Promise.resolve({ behavior: 'deny', message: own.deny });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    // Claude Code's own reason for asking (w1097): what a person sees on the card, and what the prompt count groups by.
    const asked = decisionReason ? decisionReason.slice(0, 600) : blockedPath ? `touches ${blockedPath}` : undefined;
    // What the card shows: Claude Code's reason, and (w5914) the worker's "no other route" reason beside it.
    let reason = asked;
    let noRoute: { reason?: string; key: string } | undefined;
    // w5914: a shell command is first answered by the session, with a deny that asks for another route; only the same
    // command asked again in the turn (the loop guard: once per command, per agent, per turn) reaches a person, with the
    // worker's reason. This never allows anything: it denies, or asks a person as before.
    if (nudges(this.info.kind, toolName)) {
      const key = nudgeKey(toolName, input, agentId);
      if (!this.nudged.has(key)) {
        this.nudged.add(key);
        this.lastSaid = '';
        this.store.append(this.info.id, { kind: 'system', text: `Asked the agent for a route that needs no approval before asking a person (w5914): ${toolName} ${commandOf(input).slice(0, 200)}` });
        return Promise.resolve({ behavior: 'deny', message: nudgeMessage(toolName, commandOf(input)) });
      }
      const why = noRouteReason(input, agentId ? undefined : this.lastSaid);
      noRoute = { ...(why ? { reason: why } : {}), key: routeKey(toolName, commandOf(input)) };
      reason = insistedReason(reason, why).slice(0, 900);
    }
    const requestId = randomUUID();
    // The transcript keeps Claude Code's own reason: the prompt count groups by it (w1097).
    const ev = this.store.append(this.info.id, { kind: 'permission', requestId, toolName, input, ...(asked ? { reason: asked } : {}) });
    const p: PendingPermission = {
      requestId,
      toolName,
      input,
      reason,
      ...(noRoute ? { noRoute } : {}),
      createdAt: new Date().toISOString(),
    };
    const answer = new Promise<PermissionResult>((resolve) => {
      this.pending.set(requestId, { resolve, seq: ev.seq, input, toolName });
      signal.addEventListener('abort', () => this.decide(requestId, false, 'aborted'), { once: true });
    });
    // The answer is waited for before anyone hears of the prompt, so a listener may answer it at once (w5914: a route that
    // is live already denies the card it would have raised, server/routeRequests.ts).
    this.update({ status: 'waiting_permission', pendingPermissions: [...this.info.pendingPermissions, p] });
    this.events.emit('permission', this, p);
    return answer;
  }

  /** w5914: deny every shell command that waits for a person (its card clears), with what the agent reads. */
  private denyShellPending(message: string) {
    for (const [id, p] of [...this.pending]) if (p.toolName && SHELL_TOOLS.has(p.toolName)) this.decide(id, false, message);
  }

  decide(requestId: string, allow: boolean, message?: string) {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    this.store.amend(this.info.id, p.seq, { decision: allow ? 'allow' : 'deny' } as never);
    p.resolve(allow ? { behavior: 'allow', updatedInput: p.input } : { behavior: 'deny', message: message || 'Denied by the user in the sandbox UI.' });
    this.update({
      pendingPermissions: this.info.pendingPermissions.filter((x) => x.requestId !== requestId),
      status: this.pending.size ? 'waiting_permission' : this.q ? 'running' : 'stopped',
    });
    return true;
  }

  private denyAllPending(reason: string) {
    for (const id of [...this.pending.keys()]) this.decide(id, false, reason);
    if (this.info.pendingPermissions.length) this.update({ pendingPermissions: [] });
  }

  async interrupt() {
    if (!this.q) return;
    this.denyAllPending('interrupted');
    await this.q.interrupt();
    this.compactFailed('it was interrupted');
    this.clearDeliveredOutstanding();
    this.stoppedOnPurpose = true;
    this.store.append(this.info.id, { kind: 'system', text: 'Interrupted.' });
    this.update({ status: 'idle', turnOpenSince: undefined });
    this.store.flushSoon?.();
    this.flushHeld();
  }

  async setMode(mode: PermissionMode) {
    this.info.permissionMode = mode;
    if (this.q) await this.q.setPermissionMode(mode);
    this.update({});
  }

  snapshot(): SessionSnapshot {
    const i = this.info;
    return {
      id: i.id,
      kind: i.kind,
      title: i.title,
      sandboxId: i.sandboxId,
      machineId: i.machineId,
      status: i.status,
      unanswered: [...[...this.outstanding.values()].map(withoutImages), ...this.held.map((h) => h.built ? withoutImages(h.built.entry) : { text: h.text, from: h.from, ...(h.requestedBy ? { requestedBy: h.requestedBy } : {}) })],
      lastFrom: this.lastFrom,
      turnOpen: !!i.turnOpenSince,
      backgroundTasks: i.backgroundTasks ?? 0,
      stoppedOnPurpose: this.stoppedOnPurpose,
    };
  }

  /**
   * Stop the process. On purpose (a person, the orchestrator): nothing is left to resume after a restart, not
   * even messages it had not answered. Not on purpose (the server is stopping): the restart marks stay.
   */
  stop(onPurpose = true) {
    if (onPurpose) {
      this.stoppedOnPurpose = true;
      this.held = [];
      this.clearOutstanding();
      this.clearRestartMarks();
    }
    if (!this.q) return;
    this.input?.close();
    this.abort?.abort();
    this.q = undefined;
    this.input = undefined;
    this.denyAllPending('session stopped');
    this.compactFailed('the session was stopped');
    this.update({ status: 'stopped', statusDetail: undefined });
    this.events.emit('ended', this);
  }

  clearRestartMarks() {
    clearTimeout(this.graceTimer);
    if (!this.info.turnOpenSince && !this.info.backgroundTasks) return;
    this.info.turnOpenSince = undefined;
    this.info.backgroundTasks = undefined;
    this.info.backgroundJobs = undefined;
    this.store.putSession(this.info);
    this.store.flushSoon?.();
  }

  /** The process ended by itself: keep the restart marks for restartMarks.graceMs in case the server is going down too. */
  private keepMarksBriefly() {
    clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => {
      if (this.q) return;
      // It ended on its own: what it had not answered is for a person to pick up, not for a later restart.
      this.clearOutstanding();
      this.clearRestartMarks();
    }, restartMarks.graceMs);
    this.graceTimer.unref?.();
  }
}

/** w10772: how long a drain of the send queue runs before the event loop gets a turn (SessionManager.drainSliced). */
export const DRAIN_SLICE = { ms: 100 };

export class SessionManager {
  /** The coordinators' per-turn model (w1158, server/turnModel.ts), set by Agents at boot; nothing else is switched. */
  turnModel?: TurnModelPick;
  /** w8996: set by Agents: a coordinator's failed agy process falls back to Claude (AgyFailed). */
  agyFailed?: AgyFailed;
  private readonly agyFailedHook: AgyFailed = (info, why) => this.agyFailed?.(info, why);
  /** w11755: set by Agents: what a chat that changed runtime starts its new conversation with (HandOffHook). */
  handOff?: HandOffHook;
  private readonly handOffHook: HandOffHook = (info, comingAgain) => this.handOff?.(info, comingAgain);
  private readonly pickModel: TurnModelPick = (info, from, text, opens) => this.turnModel?.(info, from, text, opens);
  readonly sessions = new Map<string, SessionHandle>();
  /**
   * 'turnEnd' (session, text, TurnEndMeta) and 'permission' (session, pending) — the orchestrator listens;
   * 'result' (session, subtype) after every turn result and 'ended' (session) when the process
   * goes away — standing agents track their runs with these; 'tempSize' (session, { total, biggest, step }) when a worker's
   * temp folder is over its threshold (w3686, server/tempSizeHook.ts).
   */
  readonly events = new EventEmitter();
  private readonly cfg: Config;
  private readonly store: Store;
  /** Messages waiting for a free running slot, oldest first (w384). */
  private queue: QueuedSend[] = [];
  private readonly queueFile?: string;
  private drainTimer?: NodeJS.Timeout;
  /** Every session was stopped with no filter: the manager is done and drains nothing more (stopAll). */
  private done = false;
  /**
   * A machine session's place is full of mid-turn agents (its sandbox, or the machine's agent cap): why, or undefined.
   * Set by MachineManager. The portal runs no workers of its own (w510), so only a machine's limits apply.
   */
  placeFull?: (s: SessionHandle, queued?: boolean) => string | undefined;
  /** Why this idle session must not be stopped to make room (a pending wake_me, a dirty sandbox, …), or undefined. Set by Agents. */
  keepIdle?: (s: SessionHandle) => string | undefined;
  /**
   * Why a worker's live process must restart on another person's Claude tokens before its next turn (w1076: every turn on
   * a request runs on its person's tokens), or undefined. Set by Agents. Its messages wait meanwhile (moveFor).
   */
  accountMove?: (s: SessionHandle, by?: string) => string | undefined;
  /**
   * w11760: whether an idle account restart moves a coordinator between Claude Code and agy with a shared-context hand-off
   * (w11755), so settleRuntime writes the one plain move line instead of moveFor and enqueue writing worker-restart lines.
   */
  runtimeMove?: (s: SessionHandle) => boolean;
  /**
   * Why a message to this agent must wait because its computer is on hold (w1376, config placement.hold), or undefined. Set by
   * Agents. It is checked first, before any restart or slot: nothing may start, resume or run again on a held computer. The
   * message waits as `machine` (the request reads Blocked on its machine) and goes once the hold is lifted.
   */
  machineHold?: (s: SessionHandle) => string | undefined;
  /**
   * w5937 (w6058's review): why a message held by a 'running' drain is dropped instead of held: its worker has no open
   * request left, so nothing but the lift would ever let it go. Set by Agents (Agents.drainOrphan).
   */
  drainOrphan?: (s: SessionHandle) => string | undefined;
  /**
   * A message the hold of a PAUSED machine keeps from a worker there (w1532, server/machinePause.ts heldResume): true when
   * its requests were handed back to another computer instead, the message going with them, so it is not queued. Set by Agents.
   */
  pauseHeld?: (s: SessionHandle, text: string) => boolean;
  /**
   * A message that waits only for room on its worker's own computer (w2046, server/resumeMove.ts): `true` when its work
   * moved to a computer with room instead (a fresh session there gets the message in its hand-off), so it is dropped here;
   * a string, the Queued line to show instead (it stays on its computer on purpose, and says why); undefined: it waits as
   * it is. Set by Agents.
   */
  roomMove?: (s: SessionHandle, q: QueuedSend, hold: string, now: number) => true | string | undefined;
  /**
   * w11745: a message about to go to a worker whose requests are moving away, or (`queued`) to one that never ran and has none
   * left: what sends it with the move, or to the workers that have them now, so nothing starts here; undefined when it goes on. The
   * question changes nothing, so the drain asks it inside its memo of places. Set by Agents.
   */
  takenOff?: (s: SessionHandle, q: QueuedSend, queued: boolean) => (() => void) | undefined;
  /**
   * w11797: what becomes of a message for a worker its requests are moving off, or moved off (NoResume.move), asked before its
   * mark: a string, why it waits here; a function, which sends it on (false: it could not, so it waits); undefined when no
   * move applies. `brief`: a worker's first prompt. Set by Agents.
   */
  movedRoute?: (s: SessionHandle, q: QueuedSend, brief: boolean) => string | (() => boolean) | undefined;
  /**
   * w5328 (server/deployResume.ts): a gate resume whose request waited for another computer's daemon update goes to that
   * computer: `true` when its work moved there (dropped here), a string while it waits for room or the machine there (the
   * Queued line), undefined when nothing of it applies (it is delivered or held as any message). Set by Agents.
   */
  deployMove?: (s: SessionHandle, q: QueuedSend, now: number) => true | string | undefined;
  /**
   * w3843: runs a drain with places and claims computed once across its messages (Agents.withPlacesOnce and
   * PlaceAgain.withClaimsMemo). After the 2026-11-09 13:03Z restart each waiting message computed them again (fullFor's
   * placement, roomMove's moveFacts), 10-17 s portal blocks. What changes placement runs in placementFree; placementChanged
   * empties the memo after a change made while deciding. Set by Agents.
   */
  placementPass?: <T>(fn: () => T) => T;
  /** w3843: runs `fn` (a send, a drop, a fresh start) as without placementPass; the memo is empty after it. Set by Agents. */
  placementFree?: <T>(fn: () => T) => T;
  /** w3843: within placementPass, the next asks compute afresh (a process was stopped to restart it). Set by Agents. */
  placementChanged?: () => void;
  /**
   * A message to a worker between turns that starts a NEW session instead (w2043's pilot, server/freshAfterMerge.ts): true
   * when a pull request of its request merged during its session and the message went to a fresh session in the same
   * sandbox, so it is not delivered here. Checked last, once nothing holds the message. Set by Agents.
   */
  /** w6381: false when freshStart would answer false and change nothing (read-only; drainOnce asks it inside its memo). */
  freshStartMaybe?: (s: SessionHandle, m: { images?: ImageInput[] }) => boolean;
  freshStart?: (s: SessionHandle, m: { text: string; from: 'human' | 'orchestrator' | 'system'; images?: ImageInput[]; requestedBy?: Requester; attachments?: DeliveredAttachment[] }) => boolean;
  /**
   * Why a worker's live process must restart on the FF Factory code its machine runs now before its next turn (w1166: an
   * agent host keeps the guard and system prompt it started with across daemon updates), or undefined. Set by Agents.
   * Its messages wait meanwhile, as for an account move (moveFor).
   */
  codeMove?: (s: SessionHandle) => string | undefined;
  /**
   * Why a worker's live process must restart on another model before its next turn (w8703: its person's default model,
   * Settings "Claude pool", is not the one it runs on), or undefined. Set by Agents. Only ever between turns: a message
   * sent mid-turn reaches the running turn. Its messages wait meanwhile, as for an account move (moveFor).
   */
  modelMove?: (s: SessionHandle) => string | undefined;
  /**
   * Why a resume of `sessionId` for request `work` must not go now, or undefined (w1128): its request was blocked again or
   * closed while the resume waited. Set by Agents (Orchestrators.staleResume, which keeps it for the new gates).
   */
  staleResume?: (work: string, sessionId: string, note: string) => string | undefined;
  /** w11593: judged as a gate's resume is handed to its computer: undefined, it goes (Orchestrators.resumeNow). */
  resumeNow?: (workId: string, sessionId: string, note: string) => { hold: string } | { drop: string } | undefined;
  /** w11593: the computer did not take a resume resumeNow let go (Orchestrators.resumeRefused). */
  resumeRefused?: (workId: string, sessionId: string) => void;
  /**
   * A worker's process could not start because its person's Claude pool is held (w2231): block the requests it holds on that
   * pool's usage limit (a usage gate, Orchestrators.poolHoldBlocked), so they show Blocked, not Queued, its sandbox is
   * released (Agents.waitOn) and the gate's clearing resumes it. Returns the ids blocked; none: the message waits as before
   * (w1129). Set by Agents.
   */
  poolBlock?: (s: SessionHandle, hold: PoolHold | undefined) => string[];
  /**
   * Why a worker's messages stay parked (w2231), or undefined: one of the requests it holds is Blocked on a usage gate. A
   * parked message is not placed (it claims no sandbox) and does not count as queued; it goes once the gate clears (the
   * gate's resume, or any later message, unparks it). Set by Agents.
   */
  poolWait?: (s: SessionHandle) => string | undefined;
  /** w3715: whether this worker's own work holds a bench ticket now (Agents.benchHeld): a drain takes its messages first. */
  benchHolder?: (s: SessionHandle) => boolean;
  /** w11604: a reading of the ledger that answers how high a worker's open work ranks: a drain takes higher work's messages first. */
  ranks?: () => (s: SessionHandle) => number;
  /**
   * Why a message to this orchestrator must wait for its automatic compaction (w1749: one runs, or a retry is owed), or
   * undefined. Set by AutoCompactor. Checked before anything else may start its process. `incoming`: a message sent now
   * (a waiting retry then runs at once), not one the queue tries again.
   */
  compactHold?: (s: SessionHandle, incoming?: boolean) => string | undefined;
  /** Workers this manager stopped to restart them on another account, and when (moveFor). */
  private readonly moving = new Map<string, number>();

  constructor(cfg: Config, store: Store) {
    this.cfg = cfg;
    this.store = store;
    const dir = (cfg as { dataDir?: string }).dataDir;
    // A dry run (server/dryRun.ts) neither delivers nor keeps the copied portal's waiting messages: they are that portal's.
    if (dir && !dryRun()) {
      this.queueFile = path.join(dir, 'send-queue.json');
      try {
        this.queue = readJsonDurable<{ queue: QueuedSend[] }>(this.queueFile, { check: checkObject })?.queue ?? [];
      } catch {
        this.queue = [];
      }
    }
    // A slot frees when a turn ends or a process goes: deliver what waits then, and every half minute in case.
    // A turn's end frees a slot: a message a daemon refused at its agent cap (w3597) is tried again with the rest.
    this.events.on('turnEnd', () => (this.clearCapRefused(), this.drainSoon()));
    this.events.on('ended', () => (this.clearCapRefused(), this.drainSoon()));
    this.drainTimer = setInterval(() => this.drainSliced(), 30_000);
    this.drainTimer.unref?.();
  }

  /**
   * Re-attach sessions persisted by an earlier run. They come back stopped and resume on the next
   * message. Returns the local sessions an unclean stop cut off mid-turn.
   */
  restore(factoryFor: (info: SessionInfo) => OptionsFactory | undefined, remote?: (info: SessionInfo) => SessionHandle | undefined): SessionInfo[] {
    const cutOff: SessionInfo[] = [];
    for (const info of this.store.sessions.values()) {
      if (info.machineId) {
        const h = remote?.(info);
        if (!h) continue;
        // Busy on a Mac when this server stopped: its process may well still run there (the daemon reports it
        // live when it reconnects); resumeAfterRestart checks before resuming it.
        if (info.status === 'running' || info.status === 'starting' || info.status === 'waiting_permission') {
          cutOff.push({ ...info });
          // Shown stopped until its daemon reports (it clears this): with machines.keepAgentsOnRestart it usually still
          // runs, and a bare "stopped" read as if the restart had ended it (w424).
          info.statusDetail = `was ${info.status} when the portal stopped; not heard from its daemon since (it may still be running there)`;
        }
        info.pendingPermissions = [];
        if (info.status !== 'stopped') info.status = 'stopped';
        this.sessions.set(info.id, h);
        this.store.putSession(info);
        continue;
      }
      const f = factoryFor(info);
      if (!f) continue;
      info.pendingPermissions = [];
      // Busy by its status, or by the marks its process left (it may have ended a moment before the server did).
      const busy = info.status === 'running' || info.status === 'starting' || info.status === 'waiting_permission' || !!info.turnOpenSince;
      // w1749: a compaction the stop cut off is no turn of anyone's (messages wait in the send queue meanwhile): FF Factory's
      // automatic compaction runs an owed one again (server/autoCompact.ts); a person's own /compact is theirs to send again.
      if (busy && !info.turnOpenSince && (info.statusDetail === COMPACTING || (info.kind === 'orchestrator' && (info.compactOwed?.attempts ?? 0) > 0))) {
        this.store.append(info.id, { kind: 'system', text: info.compactOwed ? 'The server restarted while this conversation was being compacted; FF Factory compacts it again now, before any message that came meanwhile.' : 'The server restarted while this conversation was being compacted, so the compaction did not finish. Send /compact again to compact it.' });
        info.statusDetail = undefined;
      } else if (busy) {
        // Say so in the transcript: otherwise a turn cut off by a restart just looks finished.
        this.store.append(info.id, { kind: 'system', text: 'The server restarted while this session was working, so that turn was cut off. Send a message to resume it.' });
        cutOff.push({ ...info });
      } else if (info.backgroundTasks) {
        this.store.append(info.id, { kind: 'system', text: `The server restarted while this session had ${info.backgroundTasks} background task(s) running; they were stopped.` });
        cutOff.push({ ...info });
      }
      if (info.status !== 'stopped') info.status = 'stopped';
      this.sessions.set(info.id, new AgentSession(info, this.store, f, this.events, this.pickModel, this.agyFailedHook, this.handOffHook));
      this.store.putSession(info);
    }
    return cutOff;
  }

  create(opts: { kind: SessionKind; title: string; sandboxId?: string; standingId?: string; model?: string; effort?: EffortLevel; permissionMode: PermissionMode; options: OptionsFactory; id?: string; requestedBy?: Requester; orchestratorRole?: OrchestratorRole; portal?: true }) {
    const now = new Date().toISOString();
    const info: SessionInfo = {
      id: opts.id ?? randomUUID().slice(0, 8),
      kind: opts.kind,
      sandboxId: opts.sandboxId,
      standingId: opts.standingId,
      title: opts.title,
      status: 'stopped',
      model: opts.model,
      effort: opts.effort,
      permissionMode: opts.permissionMode,
      createdAt: now,
      lastActivityAt: now,
      turns: 0,
      costUsd: 0,
      pendingPermissions: [],
      ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
      ...(opts.orchestratorRole ? { orchestratorRole: opts.orchestratorRole } : {}),
      ...(opts.portal ? { portal: true as const } : {}),
    };
    const s = new AgentSession(info, this.store, opts.options, this.events, this.pickModel, this.agyFailedHook, this.handOffHook);
    this.sessions.set(info.id, s);
    this.store.putSession(info);
    return s;
  }

  get(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`no session "${id}"`);
    return s;
  }

  /** Adopt a session built elsewhere (a machine's RemoteSession). */
  adopt(h: SessionHandle) {
    this.sessions.set(h.info.id, h);
    this.store.putSession(h.info);
    return h;
  }

  /**
   * Why a message to this worker must wait for its process to restart on another person's Claude tokens (w1076), or
   * undefined. Idle, its process is stopped now, and the message then starts the next one on the right account, in the
   * same conversation. Mid-turn, that turn ends on the account it started on and the stop comes at its end (drain runs
   * on every turn end), so the message is never a turn of the old account's.
   */
  private moveFor(s: SessionHandle, by?: string): string | undefined {
    // w8934: `by` is the person whose message waits on it, counted before that message reaches the process.
    const account = this.accountMove?.(s, by);
    // w8703: or on its person's default model, when that is not the model its process started on.
    const model = account ? undefined : this.modelMove?.(s);
    // w1166: or on the FF Factory code its machine runs now, so its next turn has the current guard and system prompt.
    const why = account ?? model ?? this.codeMove?.(s);
    if (!why) {
      this.moving.delete(s.info.id);
      return undefined;
    }
    const quiet = Boolean(account && this.runtimeMove?.(s));
    const since = this.moving.get(s.info.id);
    // w8934: never while background tasks run (a restart would end them); the message waits until they end.
    // Never while a prior send is still starting on its remote daemon either: stopping now races with the in-flight send
    // (which has no pending:true cancel) and arms MOVE_RESTOP_MS, stranding the queued message for 60 s after the turn ends.
    if (!isMidTurn(s.info) && !s.starting && !s.info.backgroundTasks && (since === undefined || Date.now() - since > MOVE_RESTOP_MS)) {
      this.moving.set(s.info.id, Date.now());
      if (!quiet) {
        this.store.append(s.info.id, { kind: 'system', text: `Its process stops and starts again ${account ? (s.info.account?.startsWith('agy:') ? 'to change its Google sign-in' : 'on another Claude account') : model ? `on another model, ${model.includes(AGY_CAP_MOVE_WHY) ? 'in a new conversation opened with a hand-off' : 'its conversation kept'}` : "on its machine's FF Factory code"}: ${why}.` });
      }
      s.stop(false);
    }
    return why;
  }

  /** Why a message to this session must wait for a free running slot, or undefined (it may go now). */
  private fullFor(s: SessionHandle, queued = false): string | undefined {
    if (s.info.kind === 'orchestrator' || s.info.kind === 'ops' || isMidTurn(s.info)) return undefined;
    return s.info.machineId ? this.placeFull?.(s, queued) : undefined;
  }

  /** The messages waiting for a slot (oldest first): for the status views and tests. */
  queued(): readonly QueuedSend[] {
    // Parked messages (w2231) wait on a usage gate, not for a slot: they claim no sandbox and show no Queued line.
    return this.queue.filter((q) => !q.parked);
  }

  /**
   * w10772: whether a message waits for a slot for session `id` (queued()), from one set of ids kept until the queue changes.
   * Placement asks it once per released worker, for each computer: a copy of the whole queue per ask was the largest own
   * time in most of the portal's placement freezes on 2026-12-23. Every change of the queue or of a message's parked goes
   * through saveQueue; the queue itself and its length are compared too, so a change on its way there is seen.
   */
  /** w10825: cached Set of session ids with a non-parked queued message (same cache as hasQueued). */
  queuedSessionIds(): ReadonlySet<string> {
    const m = this.queuedIds;
    if (m && m.queue === this.queue && m.length === this.queue.length) return m.ids;
    const ids = new Set(this.queued().map((q) => q.id));
    this.queuedIds = { queue: this.queue, length: this.queue.length, ids };
    return ids;
  }

  hasQueued(id: string): boolean {
    return this.queuedSessionIds().has(id);
  }
  private queuedIds?: { queue: QueuedSend[]; length: number; ids: Set<string> };

  /** The messages parked on a worker's Claude pool (w2231), oldest first. */
  parked(id?: string): readonly QueuedSend[] {
    return this.queue.filter((q) => q.parked && (id === undefined || q.id === id));
  }

  /**
   * Its pool held a worker's start (w2231): its requests are blocked on the pool's usage limit (poolBlock) and, when that
   * blocked any, its waiting messages are parked. Returns whether they were.
   */
  private parkOnPool(s: SessionHandle, e: unknown): boolean {
    const hold = (e as { hold?: PoolHold }).hold;
    const blocked = this.poolBlock?.(s, hold) ?? [];
    if (!blocked.length && !this.poolWait?.(s)) return false;
    let did = false;
    for (const q of this.queue) {
      if (q.id !== s.info.id || q.parked) continue;
      q.parked = true;
      q.hold = hold;
      q.on = 'pool';
      did = true;
    }
    if (did) {
      this.saveQueue();
      this.store.append(s.info.id, { kind: 'system', text: `Its person's Claude pool is held, so its process does not start: ${blocked.length ? `${blocked.join(', ')} ${blocked.length > 1 ? 'are' : 'is'} Blocked on that pool's usage limit` : 'its request is Blocked on that pool\'s usage limit'}, its sandbox is released for other work, and its waiting message goes when the pool has room again (w2231).` });
      console.log(`sessions: parked the messages of ${s.info.id} on its Claude pool (w2231): ${blocked.join(', ') || 'already blocked'}`);
    }
    return did;
  }

  /** Unpark a session's parked messages (w2231): its usage gate cleared, or a message came for it. Returns whether any were. */
  private unpark(id: string): boolean {
    let did = false;
    for (const q of this.queue) {
      if (q.id !== id || !q.parked) continue;
      q.parked = undefined;
      q.hold = undefined;
      q.keep = undefined;
      did = true;
    }
    if (did) this.saveQueue();
    return did;
  }

  /**
   * w8685: keep session `id`'s parked messages parked once their usage gate is gone, until its next message (send unparks
   * them): its gate was released without starting it. Returns how many are kept.
   */
  keepParked(id: string): number {
    const mine = this.queue.filter((q) => q.id === id && q.parked);
    if (!mine.length) return 0;
    for (const q of mine) q.keep = true;
    this.saveQueue();
    this.store.append(id, { kind: 'system', text: `Its request's usage blocker was released without starting it (w8685): ${mine.length > 1 ? `its ${mine.length} parked messages stay` : 'its parked message stays'} parked and ${mine.length > 1 ? 'go' : 'goes'} with its next message.` });
    return mine.length;
  }

  /**
   * Drop the messages waiting for session `id` (w2566): its work was taken off it, so a message held for its paused or
   * offline computer would only resume it on nothing. Said in its transcript and the server log. Returns how many went.
   */
  dropQueued(id: string, why: string): number {
    const n = this.queue.filter((q) => q.id === id).length;
    // w11621: a marked worker's messages are kept and listed, never dropped.
    if (!n || this.sessions.get(id)?.info.noResume) return 0;
    this.queue = this.queue.filter((q) => q.id !== id);
    this.saveQueue();
    this.notDelivered(id, `${n > 1 ? `${n} waiting messages were` : 'its waiting message was'} dropped: ${why}`);
    return n;
  }

  /** w11745: takes the messages waiting for session `id` out of the queue, oldest first, for the worker that has its request now. */
  takeQueued(id: string): QueuedSend[] {
    const mine = this.queue.filter((q) => q.id === id);
    if (!mine.length) return [];
    this.queue = this.queue.filter((q) => q.id !== id);
    this.saveQueue();
    return mine;
  }

  /** w11797: takes these messages out of the queue: a move carries them, or their worker had them. */
  unqueue(uuids: ReadonlySet<string>) {
    const left = this.queue.filter((q) => !uuids.has(q.uuid));
    if (left.length === this.queue.length) return;
    this.queue = left;
    this.saveQueue();
  }

  /** Whether the message with this uuid is waiting for a slot. */
  isQueued(uuid: string) {
    return this.queue.some((q) => q.uuid === uuid);
  }

  /** Called after the send queue changes: the server copies it onto the sessions (w475, SessionInfo.queuedSend). */
  onQueueChange?: () => void;

  private saveQueue() {
    this.queuedIds = undefined;
    this.onQueueChange?.();
    // w3843: a drain writes the file once, at its end (each write is an fsync on the event loop).
    if (this.draining) this.queueDirty = true;
    else this.writeQueue();
  }

  /** w3843: a drain under way (a drain asked meanwhile runs again after it, never inside it), and its queue not yet written. */
  private draining = false;
  private drainAgain = false;
  /** w10772: the drain under way, kept while the event loop runs between its stretches (draining is false then). */
  private drainPass?: { round: number; sent: number; steps: Generator<void, void> };
  private drainSliceMs = Infinity;
  private queueDirty = false;

  private writeQueue() {
    if (!this.queueFile) return;
    saveJsonSoon(this.queueFile, { queue: this.queue }, { indent: 1 }, (e) => console.warn('send queue: could not save it:', e.message));
  }

  private enqueue(q: QueuedSend, quiet = false) {
    // w11593: a resume waiting already is not queued twice.
    const had = q.resumeOf && this.queue.find((x) => x.id === q.id && x.text === q.text && x.resumeOf?.work === q.resumeOf!.work && x.resumeOf.note === q.resumeOf!.note);
    if (had) return had.uuid;
    this.queue.push(q);
    this.saveQueue();
    if (!quiet) {
      this.store.append(q.id, { kind: 'system', text: this.sessions.get(q.id)?.info.noResume ? `A message is kept, not delivered: ${q.why}` : q.compaction ? `A message is waiting for this conversation's compaction (${q.why}); it is delivered as soon as the compaction is done.` : q.on === 'pool' ? `A message is waiting for its person's Claude pool (${q.why}); it is delivered as soon as a token has room.` : q.on === 'machine' ? `A message is waiting for its machine (${q.why}); it is delivered as soon as it can go.` : q.account ? `A message is waiting for this worker's process to restart (${q.why}); it is delivered as soon as the new process can start.` : `A message is waiting for a free agent slot (${q.why}); it is delivered as soon as one frees.` });
    }
    console.log(`sessions: queued a message for ${q.id}: ${q.why}`);
    return q.uuid;
  }

  /** w11668: a message to it waits because its computer refused the start, and goes by itself ("do not resume" ones do not). */
  startWaits(id: string): boolean {
    return !this.sessions.get(id)?.info.noResume && this.queue.some((q) => q.id === id && !!q.refusedAt);
  }

  private clearCapRefused() {
    for (const q of this.queue) delete q.capRefusedAt;
  }

  /** The gate resume (resumeOf) of the last message handed to each session's process: kept if its daemon refuses it (w3597). */
  private lastResumeOf = new Map<string, QueuedSend['resumeOf']>();

  /**
   * A message its machine's daemon refused because the machine or the sandbox was at an agent cap (w3597): it waits in the
   * queue for a slot like one the portal held itself, ahead of any later message to the session, instead of leaving the
   * worker in error with nothing to retry it. On 2026-11-08 ffu #452's merge cleared three requests' gates on BEAST in one
   * pass; the portal counted room for each (a process it had just started was not mid-turn yet), the daemon refused the ones
   * past max_sandbox_agents, and w3564, w3567 and w3587 showed Stalled. It is tried again when a turn ends (any session's
   * turn end drains the queue) or after CAP_REFUSED_HOLD_MS, and a resume may move to a computer with room (roomMove, w2046).
   */
  requeueRefused(id: string, m: Pick<QueuedSend, 'uuid' | 'text' | 'from' | 'images' | 'requestedBy' | 'attachments'>, why: string, now = Date.now(), as: 'capacity' | 'machine' | 'gone' = 'capacity') {
    const gone = as === 'gone'; // w11735: no process there took it: it starts at once, held by nothing
    const on = gone ? 'capacity' : as;
    if (this.queue.some((q) => q.uuid === m.uuid)) return m.uuid;
    m = { ...m, text: this.holdAgain(id, m.text) };
    const resumeOf = this.lastResumeOf.get(id);
    if (resumeOf) this.resumeRefused?.(resumeOf.work, id);
    const q: QueuedSend = { ...m, id, ...(resumeOf ? { resumeOf } : {}), at: new Date(now).toISOString(), why, on, ...(gone ? {} : { capRefusedAt: new Date(now).toISOString() }), refusedAt: new Date(now).toISOString() };
    for (const k of ['images', 'requestedBy', 'attachments'] as const) if (q[k] === undefined || (Array.isArray(q[k]) && !q[k].length)) delete q[k];
    // Ahead of any later message to it, so its messages keep their order; after one refused before it (w11735).
    const at = this.queue.findIndex((x) => x.id === id && !x.refusedAt);
    if (at < 0) this.queue.push(q);
    else this.queue.splice(at, 0, q);
    this.saveQueue();
    // w7656: on 'machine', a refusal while its machine grows its Dev Drive: tried again every CAP_REFUSED_HOLD_MS until it goes.
    this.store.append(id, { kind: 'system', text: gone ? `Its process had ended (${why}): the message starts it again (w11735; nothing to resend).` : on === 'machine' ? `Its machine refused to start it for now (${why}): the message waits for its machine and goes as soon as it takes it (w7656; nothing to resend).` : `Its machine refused to start it at an agent cap (${why}): the message waits for a free agent slot and goes as soon as one frees (w3597; nothing to resend).` });
    console.log(`sessions: queued a message for ${id} its machine refused ${gone ? 'as its process had ended' : on === 'machine' ? 'for now' : 'at an agent cap'}: ${why}`);
    if (gone) this.drainSoon();
    return q.uuid;
  }

  /**
   * w5976: a message a room move took (roomMove answered true, so the drain dropped it) goes back to its own session when the
   * move's fresh session did not start: queued again with its first time and its gate resume, ahead of any later message to
   * it, and held as before until its computer has room. Answers false when it was queued already.
   */
  putBack(q: QueuedSend, why: string): boolean {
    if (this.queue.some((x) => x.uuid === q.uuid)) return false;
    const back: QueuedSend = { ...q, why, on: 'capacity' };
    delete back.capRefusedAt;
    delete back.lastError;
    const at = this.queue.findIndex((x) => x.id === q.id);
    if (at < 0) this.queue.push(back);
    else this.queue.splice(at, 0, back);
    this.saveQueue();
    this.store.append(q.id, { kind: 'system', text: `Its message waits for it again: ${why} (w5976).` });
    console.log(`sessions: put a message back for ${q.id}: ${why} (w5976)`);
    return true;
  }

  /** w11698: the held notices the last message handed to each session's process carried, until its next one. */
  private readonly lastHeld = new Map<string, { block: string; held: HeldNotice[] }>();

  /**
   * w11698: keep a notice a sleeping worker can do nothing about yet for its next real wake, instead of starting a turn for
   * it. The caller has checked that it sleeps and that something will wake it (Orchestrators.sleeps). Its transcript shows
   * the notice at once. False when it is no worker of this portal or is mid-turn: the caller sends it as before.
   */
  holdNotice(id: string, text: string, work?: string, now = new Date()): boolean {
    const s = this.sessions.get(id);
    if (!s || s.info.kind !== 'worker' || isMidTurn(s.info)) return false;
    s.info.heldNotices = [...(s.info.heldNotices ?? []), { at: now.toISOString(), text, ...(work ? { work } : {}) }];
    this.store.putSession(s.info);
    this.store.append(id, { kind: 'system', text: `A notice is held for its next wake, since nothing waits on it (w11698): ${text}` });
    console.log(`held notices (w11698): 1 held for ${id}, ${s.info.heldNotices.length} waiting${work ? ` (about ${work})` : ''}`);
    return true;
  }

  /** Hand `text` to the session's process with its held notices above it. They are cleared only once `send` took the message. */
  private withHeld(s: SessionHandle, text: string, send: (text: string) => string): string {
    const held = s.info.heldNotices ?? [];
    if (!held.length) {
      const sent = send(text);
      this.lastHeld.delete(s.info.id);
      return sent;
    }
    const block = formatHeldNotices(held);
    const sent = send(text ? `${block}\n\n${text}` : block);
    delete s.info.heldNotices;
    this.store.putSession(s.info);
    this.lastHeld.set(s.info.id, { block, held });
    console.log(`held notices (w11698): ${held.length} delivered to ${s.info.id} with its next message`);
    return sent;
  }

  /**
   * A message its machine did not take goes back in the queue without the held notices it carried: they are held again. So
   * they survive that message being dropped (a resume gone stale), and what reads how a queued message starts is right.
   */
  private holdAgain(id: string, text: string): string {
    const last = this.lastHeld.get(id);
    const s = this.sessions.get(id);
    if (!last || !s || !text.includes(last.block)) return text;
    this.lastHeld.delete(id);
    s.info.heldNotices = [...last.held, ...(s.info.heldNotices ?? [])];
    this.store.putSession(s.info);
    return text.replace(`${last.block}\n\n`, () => '').replace(last.block, () => '');
  }

  /** The gate resume the message last handed to `id`'s process was for (w10691: kept with it until its transcript shows it). */
  resumeOfLast(id: string): QueuedSend['resumeOf'] {
    return this.lastResumeOf.get(id);
  }

  /**
   * w10691: a message its worker never got (its agent host ended before taking it) goes out again: ahead of any later message
   * to the session, as soon as it may go. Answers false when it is queued already.
   */
  sendAgain(m: Omit<QueuedSend, 'at' | 'why' | 'on'>, why: string, now = Date.now()): boolean {
    if (this.queue.some((x) => x.uuid === m.uuid)) return false;
    const q: QueuedSend = { ...m, text: this.holdAgain(m.id, m.text), at: new Date(now).toISOString(), why, on: 'machine' };
    for (const k of ['images', 'requestedBy', 'attachments', 'resumeOf'] as const) if (q[k] === undefined || (Array.isArray(q[k]) && !q[k].length)) delete q[k];
    const at = this.queue.findIndex((x) => x.id === q.id);
    if (at < 0) this.queue.push(q);
    else this.queue.splice(at, 0, q);
    this.saveQueue();
    this.store.append(q.id, { kind: 'system', text: `A message did not reach it: ${why}. FF Factory sends it again (w10691; nothing to resend).` });
    console.log(`sessions: sending a message to ${q.id} again: ${why} (w10691)`);
    this.drainSoon();
    return true;
  }

  /** w11593: resumeNow's word on a resume about to go (`resumeOf`): dropped (true), held (why), or undefined: it goes. */
  private resumeWaits(id: string, resumeOf: QueuedSend['resumeOf']): true | string | undefined {
    const r = resumeOf && this.resumeNow?.(resumeOf.work, id, resumeOf.note);
    if (!r) return undefined;
    if ('hold' in r) return r.hold;
    this.notDelivered(id, r.drop);
    return true;
  }

  /** A resume that does not go (w1128): said in its transcript and the server log. */
  private notDelivered(id: string, why: string) {
    this.store.append(id, { kind: 'system', text: `A resume was not delivered: ${why}.` });
    console.log(`sessions: did not deliver a resume to ${id}: ${why}`);
  }

  /**
   * drainSliced once the event loop has run what it is on, however often it is asked before then. w11141: a computer's
   * dropped link ends each of its agents in one go, and an immediate for each ran the whole queue again for each, one after
   * the other with no turn between (5.1 s on 2026-12-24 at 23:12Z, beast's link; a drain that fits one stretch never yields).
   */
  drainSoon(): void {
    if (this.drainDue) return;
    this.drainDue = true;
    setImmediate(() => {
      // Cleared first: what is asked during the drain may come after the queue was read, so it gets one of its own.
      this.drainDue = false;
      this.drainSliced();
    });
  }
  private drainDue = false;

  /**
   * Deliver the queued messages that may go now, in order, before this returns (and first the rest of a sliced drain under
   * way). Returns how many went. The portal itself calls drainSliced: a long queue here holds the event loop throughout.
   */
  drain(now = Date.now()): number {
    return this.drainRun(Infinity, now);
  }

  /**
   * w10772: drain() in stretches of DRAIN_SLICE.ms with the event loop free between them; the first runs before this returns.
   * Whole, it held the portal 19.8 s, 15.8 s and 11.6 s on 2026-12-23, each time a computer's daemon had dropped its link.
   */
  drainSliced(): void {
    this.drainRun(DRAIN_SLICE.ms, Date.now());
  }

  /** One stretch of a drain (`resumed`: of the one under way), at most three rounds in all; sliceMs Infinity runs to its end. */
  private drainRun(sliceMs: number, now: number, resumed = false): number {
    if (this.done) return 0;
    // w3843: a drain asked during one (a placement that failed at once drains from its finally) runs after it. Run inside,
    // it walked the whole queue again (once per sandbox tried) and the outer pass went on over a queue it had changed.
    if (this.draining) {
      this.drainAgain = true;
      return 0;
    }
    if (resumed && !this.drainPass) return 0;
    if (this.drainPass && !resumed) {
      this.drainAgain = true;
      if (sliceMs !== Infinity) return 0;
    }
    if (!this.drainPass) this.drainAgain = false;
    const p = (this.drainPass ??= { round: 1, sent: 0, steps: this.drainOnce(now) });
    const t0 = performance.now();
    let paused = false;
    this.draining = true;
    this.drainSliceMs = sliceMs;
    try {
      for (;;) {
        // Each stretch has its own memo: what changed while the loop was free is read again.
        const step = () => p.steps.next();
        const r = this.placementPass ? this.placementPass(step) : step();
        paused = !r.done;
        if (paused) break;
        if (!this.drainAgain || p.round >= 3) break;
        p.round++;
        this.drainAgain = false;
        p.steps = this.drainOnce(Date.now());
        paused = performance.now() - t0 >= sliceMs;
        if (paused) break;
      }
    } finally {
      this.draining = false;
      if (!paused) this.drainPass = undefined;
      if (this.queueDirty) {
        this.queueDirty = false;
        this.writeQueue();
      }
    }
    if (paused) setImmediate(() => this.drainRun(DRAIN_SLICE.ms, 0, true));
    else if (this.drainAgain) this.drainSoon();
    return p.sent;
  }

  /**
   * The queue in the order a drain takes it: a bench ticket's holder first (w3715: it finishes and lets its ticket go, not
   * behind workers its ticket holds back). It waits for a free slot like any other: no start goes over a limit (w10894).
   * w11604: then by the priority of the worker's work, the oldest message first within one, so a place goes to the highest.
   */
  private holdersFirst() {
    const rankOf = this.queue.length > 1 ? this.ranks?.() : undefined;
    const rank = new Map<string, number>();
    for (const q of this.queue) {
      if (rank.has(q.id)) continue;
      const s = this.sessions.get(q.id);
      rank.set(q.id, s ? (this.benchHolder?.(s) ? Infinity : (rankOf?.(s) ?? 0)) : -Infinity);
    }
    const of = (q: QueuedSend) => rank.get(q.id)!;
    return [...this.queue].sort((a, b) => (of(a) === of(b) ? 0 : of(b) - of(a)));
  }

  /** One round over the queue; it yields where a stretch ends (drainRun), and counts what went in drainPass.sent. */
  private *drainOnce(now: number): Generator<void, void> {
    // w3843: what changes placement (a send, a drop, a fresh start) runs without the drain's memo of places and claims.
    // w6381: one inside another (deliver's drop) runs as it is: the outer one empties the memo as it ends, after both.
    let freeing = false;
    // w10772: whether the message under way emptied the memo, the messages since it was built, and when the stretch and the
    // first message after the build began and ended. Building it costs far more than reading it, so a stretch that still has
    // it runs sliceMs past the build; one that lost it ends at sliceMs in all, since the next message builds it either way.
    let emptied = false;
    let since = 0;
    let began = performance.now();
    let built = 0;
    let yielded = false;
    const free = <T>(fn: () => T): T => {
      emptied = true;
      if (freeing || !this.placementFree) return fn();
      freeing = true;
      try {
        return this.placementFree(fn);
      } finally {
        freeing = false;
      }
    };
    // A session whose first waiting message cannot go keeps the rest waiting too, so its messages go in order (w496).
    const held = new Set<string>();
    // w6513: machines a send of this pass found offline (deliver). The next sends there throw the same at once
    // (MachineManager.dispatchSend's first check) and change no placement, so they run inside the memo: each free() emptied
    // it, and the next message for an online machine built claims and places again (lothdesktop's 5.0 s block at 15:44Z on
    // 2026-11-27, its daemon away). The same deliver runs: the same holds, lastError and give-ups.
    const offline = new Set<string>();
    for (const q of this.holdersFirst()) {
      if (held.has(q.id)) continue;
      const t = performance.now();
      if (emptied) since = 0;
      else if (since === 1) built = t;
      if (emptied ? t - began >= this.drainSliceMs : since > 0 && t - built >= this.drainSliceMs) {
        yield;
        yielded = true;
        since = 0;
        began = performance.now();
        // A computer may have come back meanwhile: the next send there is tried as a send that changes placement.
        offline.clear();
      }
      emptied = false;
      since++;
      // The queue may have changed while the loop was free: gone, or no longer its session's first (they go in order, w496).
      if (yielded) {
        const first = this.queue.find((x) => x.id === q.id);
        if (first !== q) {
          if (first) {
            held.add(q.id);
            this.drainAgain = true;
          }
          continue;
        }
      }
      const s = this.sessions.get(q.id);
      const drop = () =>
        free(() => {
          this.queue = this.queue.filter((x) => x !== q);
          this.saveQueue();
        });
      if (!s) {
        drop();
        continue;
      }
      // w11797: its requests moved: it waits for the worker that has them now, or goes there.
      const route = this.movedRoute?.(s, q, false);
      if (typeof route === 'function' && free(route)) {
        drop();
        continue;
      }
      if (route) {
        if (typeof route === 'string' && q.why !== route) {
          q.why = route;
          q.on = 'machine';
          this.saveQueue();
        }
        held.add(q.id);
        continue;
      }
      // w11621: kept while its worker is marked "do not resume", before every rule below that sends, moves or drops it.
      const marked = noResumeText(s.info);
      if (marked) {
        if (q.why !== marked) {
          q.why = marked;
          q.on = 'machine';
          this.saveQueue();
        }
        held.add(q.id);
        continue;
      }
      // w2231: parked on its Claude pool while its request is Blocked on that pool's usage limit: no placement, no start.
      if (q.parked) {
        if (now - (Date.parse(q.at) || now) >= POOL_HOLD_MS) {
          drop();
          this.store.append(q.id, { kind: 'error', text: `A message parked on its Claude pool could not be delivered within ${POOL_HOLD_MS / 3_600_000} hours and was given up. It began: ${q.text.replace(/\s+/g, ' ').slice(0, 200)}` });
          continue;
        }
        if (q.keep || this.poolWait?.(s)) {
          held.add(q.id);
          continue;
        }
        free(() => {
          q.parked = undefined;
          this.saveQueue();
        });
      }
      // w1128: a resume whose request was blocked again (or closed) while it waited does not go; its request keeps it.
      const stale = q.resumeOf ? this.staleResume?.(q.resumeOf.work, q.id, q.resumeOf.note) : undefined;
      if (stale) {
        drop();
        free(() => this.notDelivered(q.id, stale));
        continue;
      }
      // w1749: an orchestrator's automatic compaction goes first; its messages go once it is done.
      const elsewhere = this.takenOff?.(s, q, true);
      if (elsewhere) {
        free(elsewhere);
        drop();
        continue;
      }
      const compacting = this.compactHold?.(s);
      if (compacting) {
        held.add(q.id);
        continue;
      }
      // w5328: a resume that waited for another computer's update goes there (or waits for it), whatever holds its own.
      const there = q.resumeOf && this.deployMove ? this.deployMove(s, q, now) : undefined;
      if (there === true) {
        drop();
        continue;
      }
      if (there) {
        if (q.why !== there) {
          q.why = there;
          q.on = 'capacity';
          this.saveQueue();
        }
        held.add(q.id);
        continue;
      }
      // w1376: a held computer resumes nobody; checked before a restart (moveFor) or a slot, so nothing stops or starts there.
      const onHold = this.machineHold?.(s);
      // w5937: a drain-held message (a reply, message_agent, CI) for a worker whose requests all closed is dropped and said,
      // like a stale resume, not held until the lift (w6058).
      const orphan = onHold ? this.drainOrphan?.(s) : undefined;
      if (orphan) {
        drop();
        free(() => this.notDelivered(q.id, orphan));
        continue;
      }
      const restart = onHold ? undefined : this.moveFor(s, q.requestedBy?.userId);
      // Its process may have been stopped for the restart: placement is read again.
      if (restart) {
        emptied = true;
        this.placementChanged?.();
      }
      // w3597: refused at its machine's agent cap: it waits for a turn to end there (requeueRefused) or CAP_REFUSED_HOLD_MS.
      const refused = q.capRefusedAt && now - (Date.parse(q.capRefusedAt) || 0) < CAP_REFUSED_HOLD_MS ? q.why : undefined;
      let hold = onHold ?? (restart || this.fullFor(s, true) || refused);
      // w1532: a paused machine's worker hands its requests back instead of waiting for the unpause; the message goes with them.
      // w6381: the check reads only (MachinePause.heldResume) and runs inside the memo; only the drop empties it. Run in free(),
      // each message held on a computer (beast's daemon dropping) made the next one build claims and places again (1.1-1.7 s
      // under drainOnce at 13:52Z and 13:59Z, 2026-11-27, each right after "machine beast disconnected").
      if (onHold && this.pauseHeld?.(s, q.text)) {
        drop();
        continue;
      }
      // w2046: a resume that waits only for room on its own computer moves to one with room, or says why it stays.
      // w2544: an offline hold goes too: roomMove moves it once the computer has been away past the grace, else leaves it.
      // w4238: a hold on its computer goes too (roomMove moves it once its sandbox there was released); kept, it is Queued
      // with the hold and why it did not move, not Blocked on that computer.
      let kept = false;
      if (hold && !restart && this.roomMove) {
        const r = this.roomMove(s, q, hold, now);
        if (r === true) {
          drop();
          continue;
        }
        if (r) {
          hold = r;
          kept = !!onHold;
        }
      }
      if (hold) {
        // w1135: what holds it NOW, not what held it when it was queued ("lothdesktop is offline" stayed on dd8193f8's line
        // after the daemon was back and it had been placed again): the session's line and the reply read this.
        if (q.why !== hold || (kept && q.on === 'machine')) {
          q.why = hold;
          q.on = (onHold && !kept) || OFFLINE.test(hold) ? 'machine' : 'capacity';
          this.saveQueue();
        }
        held.add(q.id);
        continue;
      }
      // w2043: a pilot worker whose pull request merged goes on in a fresh session; the message goes there.
      // w6381: freshStart's own check first, inside the memo: a free() wipes it, and for each message delivered (most, none
      // due) the next one's fullFor and roomMove built claims and places again (1.4 s under drainOnce at 12:01Z, 2026-11-27).
      if ((this.freshStartMaybe?.(s, q) ?? true) && free(() => this.freshStart?.(s, q))) {
        drop();
        continue;
      }
      const mid = s.info.machineId;
      if (mid && offline.has(mid) ? this.deliver(s, q, now, held, drop) : free(() => this.deliver(s, q, now, held, drop))) this.drainPass!.sent++;
      else if (mid && OFFLINE.test(this.deliverError ?? '') && this.deliverError!.startsWith(`machine ${mid} `)) offline.add(mid);
    }
  }

  /** w6513: why the last deliver's send failed (drainOnce's offline machines), or undefined once it went. */
  private deliverError?: string;

  /** One queued message nothing holds goes to its session's process (drainOnce): true once sent, else kept or given up. */
  private deliver(s: SessionHandle, q: QueuedSend, now: number, held: Set<string>, drop: () => void): boolean {
    this.deliverError = undefined;
    const waits = this.resumeWaits(q.id, q.resumeOf);
    if (waits === true) {
      drop();
      return false;
    }
    if (waits) {
      held.add(q.id);
      if (q.why !== waits) {
        q.why = waits;
        this.saveQueue();
      }
      return false;
    }
    try {
      this.lastResumeOf.set(q.id, q.resumeOf);
      if (q.standsFor) s.standIn?.(q.uuid, q.standsFor);
      this.withHeld(s, q.text, (text) => s.send(text, q.from, q.uuid, q.images, q.requestedBy, q.attachments, !!q.relay));
      drop();
      return true;
    } catch (e) {
      // Removed only once delivered (w496: a worker's brief was dropped when LothDesktop's daemon was outdated):
      // tried again on the next pass, given up only after QUEUE_HOLD_MS, or POOL_HOLD_MS while only its pool holds it (w1129).
      const why = (e as Error).message;
      this.deliverError = why;
      if (q.resumeOf) this.resumeRefused?.(q.resumeOf.work, q.id);
      // w5921: the dispatcher waits for its pool's reset like a worker (a weekly reset can be days away), but parks nothing;
      // w11685: so does a person's orchestrator.
      const pool = (s.info.kind === 'worker' || s.info.kind === 'orchestrator') && poolHeld(e);
      if (pool !== (q.on === 'pool')) {
        q.on = pool ? 'pool' : 'machine';
        this.saveQueue();
      }
      const limit = pool ? POOL_HOLD_MS : QUEUE_HOLD_MS;
      if (now - (Date.parse(q.at) || now) >= limit) {
        drop();
        this.store.append(q.id, { kind: 'error', text: `A queued message could not be delivered within ${limit / 3_600_000} hours and was given up: ${why}. It began: ${q.text.replace(/\s+/g, ' ').slice(0, 200)}` });
        return false;
      }
      held.add(q.id);
      // w2231: its pool held the start: its requests go Blocked on the pool's usage limit and its sandbox is released.
      if (pool && s.info.kind === 'worker' && this.parkOnPool(s, e)) return false;
      if (q.lastError !== why) {
        q.lastError = why;
        this.saveQueue();
        this.store.append(q.id, { kind: 'system', text: `A waiting message could not be delivered yet (${why}); it is tried again shortly.` });
      }
      return false;
    }
  }

  /**
   * Send, enforcing a machine's agent limits when this send would start a process there (they queue it).
   * `bypassGate`: the host guard's own messages (resume after recovery, checkpoint requests).
   */
  /**
   * `hold` (w496: a worker's first prompt, its brief): what would refuse it now (a machine's daemon that is outdated or
   * offline, or its guard) queues it instead, and it goes as soon as it can, before any later message to the session.
   */
  send(id: string, text: string, from: 'human' | 'orchestrator' | 'system' = 'human', images?: ImageInput[], opts: { bypassGate?: boolean; requestedBy?: Requester; attachments?: DeliveredAttachment[]; hold?: boolean; ops?: OpsPass; resumeOf?: { work: string; note: string }; relay?: boolean; joins?: boolean; standsFor?: string[] } = {}): string {
    const s = this.get(id);
    // The orchestration worker (w597, server/opsWorker.ts) hears only Lothsahn's and Ben's own orchestrators (through
    // OpsWorker.send), its own wake_me and a restart's resume: no other sender, a harness notice included, reaches it.
    if (s.info.kind === 'ops' && !opts.ops) throw new Error(OPS_SEND_REFUSED);
    // w11621: a worker marked "do not resume" never starts: a person's or an orchestrator's message is answered at once, and
    // the harness's own (a check-in, a gate's resume, a ledger event, a restart's resume) is kept until the mark is cleared.
    // w11797: one whose requests moved passes a message on instead (its mark may end here, so it is read after).
    const route = this.movedRoute?.(s, { uuid: randomUUID(), id, text, from, at: new Date().toISOString(), why: 'its request moved', ...(images?.length ? { images } : {}), ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}), ...(opts.attachments?.length ? { attachments: opts.attachments } : {}), ...(opts.resumeOf ? { resumeOf: opts.resumeOf } : {}) }, !!opts.hold && from !== 'human');
    if (typeof route === 'function' && route()) return '';
    const marked = route ? undefined : noResumeText(s.info);
    if (marked && from !== 'system') throw new Error(`not delivered: ${marked}`);
    // w1128: a gate's resume for a request blocked again (or closed) since does not go; its request keeps it for the new gates.
    const stale = opts.resumeOf ? this.staleResume?.(opts.resumeOf.work, id, opts.resumeOf.note) : undefined;
    if (stale) {
      this.notDelivered(id, stale);
      return '';
    }
    // w11745: its requests are moving to another computer now: the message goes with them.
    const elsewhere = this.takenOff?.(s, { uuid: randomUUID(), id, text, from, at: new Date().toISOString(), why: 'its request is moving', ...(images?.length ? { images } : {}), ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}), ...(opts.attachments?.length ? { attachments: opts.attachments } : {}), ...(opts.resumeOf ? { resumeOf: opts.resumeOf } : {}) }, false);
    if (elsewhere) {
      elsewhere();
      return '';
    }
    const queue = (why: string, on: 'capacity' | 'machine' | 'pool', account = false, quiet = false) =>
      this.enqueue({ uuid: randomUUID(), id, text, from, ...(images?.length ? { images } : {}), ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}), ...(opts.attachments?.length ? { attachments: opts.attachments } : {}), ...(opts.bypassGate ? { bypassGate: true } : {}), ...(opts.relay ? { relay: true } : {}), ...(opts.standsFor ? { standsFor: opts.standsFor } : {}), ...(opts.resumeOf ? { resumeOf: opts.resumeOf } : {}), at: new Date().toISOString(), why, on, ...(account ? { account } : {}) }, quiet);
    if (route) return queue(typeof route === 'string' ? route : 'the worker that has its request now could not take it yet', 'machine');
    if (marked) return this.queue.find((q) => q.id === id && q.from === from && q.text === text)?.uuid ?? queue(marked, 'machine');
    // A worker whose person's Claude pool is held (w1129): its message waits for the pool, never refused or dropped. On
    // 2026-10-12 every wake-up, gate resume and dispatcher follow-up to lothsahn's workers was refused this way for hours.
    const pooled = (e: unknown) => (s.info.kind === 'worker' || s.info.kind === 'orchestrator') && poolHeld(e);
    // w2231: a worker whose request is Blocked on its pool's usage limit: a harness message waits parked with the rest (no
    // placement, no start); a person's or an orchestrator's tries again now, its parked ones first.
    // w8685: the same for one whose parked messages are kept (its usage gate was released without starting it): a check-in
    // or a gate's resume must not start a worker FF Factory left stopped; a person's or an orchestrator's message does.
    // (Kept ones whether or not a process handle is attached: a machine's worker stays `live` between turns.)
    const between = s.info.kind === 'worker' && !isMidTurn(s.info);
    const kept = between && this.queue.some((q) => q.id === id && q.parked && q.keep);
    const poolWait = (between && !s.live ? this.poolWait?.(s) : undefined) ?? (kept ? 'its usage blocker was released without starting it: it waits for its next message (w8685)' : undefined);
    if (poolWait && from === 'system' && this.parked(id).length) {
      return this.enqueue({ uuid: randomUUID(), id, text, from, ...(images?.length ? { images } : {}), ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}), ...(opts.attachments?.length ? { attachments: opts.attachments } : {}), ...(opts.bypassGate ? { bypassGate: true } : {}), ...(opts.relay ? { relay: true } : {}), ...(opts.standsFor ? { standsFor: opts.standsFor } : {}), ...(opts.resumeOf ? { resumeOf: opts.resumeOf } : {}), at: new Date().toISOString(), why: poolWait, on: 'pool', parked: true, ...(kept ? { keep: true } : {}) });
    }
    if (this.unpark(id)) this.drainSoon();
    // ANOTHER PERSON'S ACCOUNT (w1076): its process restarts on its requests' person's tokens first; the message waits.
    // A computer on hold (w1376, config placement.hold) resumes nobody: the message waits for the hold to lift, Blocked on its machine.
    const onHold = this.machineHold?.(s);
    // w1532: on a paused machine the worker's requests are handed back instead, the message going with them.
    if (onHold && this.pauseHeld?.(s, text)) return '';
    if (onHold) return queue(onHold, 'machine');
    // w1749: while an orchestrator's automatic compaction runs or is retried, its messages wait in the (saved) send queue,
    // so a stop or a restart in the middle loses none, and each goes after the compaction.
    const compacting = this.compactHold?.(s, true);
    if (compacting) return this.enqueue({ uuid: randomUUID(), id, text, from, ...(images?.length ? { images } : {}), ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}), ...(opts.attachments?.length ? { attachments: opts.attachments } : {}), ...(opts.bypassGate ? { bypassGate: true } : {}), ...(opts.relay ? { relay: true } : {}), ...(opts.standsFor ? { standsFor: opts.standsFor } : {}), ...(opts.resumeOf ? { resumeOf: opts.resumeOf } : {}), at: new Date().toISOString(), why: compacting, on: 'capacity', compaction: true });
    const move = this.moveFor(s, opts.requestedBy?.userId);
    if (move) return queue(move, 'capacity', true, Boolean(this.runtimeMove?.(s)));
    // ALL RUNNING SLOTS BUSY (w384): the message waits and goes when a turn ends, instead of being refused. So does any
    // later message to a session that already has one waiting, so its messages keep their order.
    const full = this.fullFor(s);
    // A released worker's machine offline is a machine to wait for, not capacity (w643).
    if (full) {
      const uuid = queue(full, OFFLINE.test(full) ? 'machine' : 'capacity');
      // w11131: only new workers' held messages are ahead of it: the queue is taken in order now, not at the next 30 s pass.
      if (!this.fullFor(s, true)) this.drainSoon();
      return uuid;
    }
    const earlier = isMidTurn(s.info) ? undefined : this.queue.find((q) => q.id === id);
    if (earlier) return queue('an earlier message to it is still waiting', earlier.on ?? 'capacity');
    // What refuses a held first prompt now (its machine's daemon outdated or offline, the host guard) is its machine.
    if (opts.hold) {
      try {
        this.checkStart(id, opts.bypassGate, from);
      } catch (e) {
        return queue((e as Error).message, 'machine');
      }
    } else this.checkStart(id, opts.bypassGate, from);
    // w2043: a pilot worker whose pull request merged goes on in a fresh session; the message goes there.
    if (this.freshStart?.(s, { text, from, ...(images?.length ? { images } : {}), ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}), ...(opts.attachments?.length ? { attachments: opts.attachments } : {}) })) return '';
    const waits = this.resumeWaits(id, opts.resumeOf);
    if (waits === true) return '';
    if (waits) return queue(waits, 'machine');
    try {
      this.lastResumeOf.set(id, opts.resumeOf);
      const uuid = opts.standsFor && s.standIn ? randomUUID() : undefined;
      if (uuid) s.standIn!(uuid, opts.standsFor!);
      return this.withHeld(s, text, (said) => s.send(said, from, uuid, images, opts.requestedBy, opts.attachments, !!opts.relay, !!opts.joins));
    } catch (e) {
      if (opts.resumeOf) this.resumeRefused?.(opts.resumeOf.work, id);
      if (pooled(e)) {
        const uuid = queue((e as Error).message, 'pool');
        this.parkOnPool(s, e);
        return uuid;
      }
      // w7018: a stopped worker's machine offline is a machine to wait for (as for a released one, w643): the message is
      // held and goes when the daemon says hello again, or AWAY_RULES moves the worker once the computer is away past the
      // grace (w2544). Measured 2026-11-22..29: at least 16 message_agent calls refused so, the dispatcher's and people's.
      const msg = (e as Error).message;
      if (!opts.hold && !(s.info.kind === 'worker' && !s.live && OFFLINE.test(msg) && msg.startsWith(`machine ${s.info.machineId} `))) throw e;
      return queue(msg, 'machine');
    }
  }

  /**
   * Throws when a message to this session would start a process that may not start now (a dry run); returns the
   * session. For a caller that copies files before sending. The agent limits never refuse: send() queues instead. A
   * machine's own guard refuses at its daemon. `bypassGate` is kept for callers; nothing here gates on it now (w510).
   */
  checkStart(id: string, _bypassGate?: boolean, from: 'human' | 'orchestrator' | 'system' = 'human'): SessionHandle {
    const s = this.get(id);
    const dry = s.live ? undefined : dryRunStartRefusal(s.info, from);
    if (dry) throw new Error(`not started: ${dry}`);
    return s;
  }

  /**
   * Compact an orchestrator's conversation now (w518: a person's `/compact [focus]`, or the dispatcher's button): what
   * to tell the person; throws why it cannot (mid-turn, compacting already, nothing to compact yet).
   */
  compact(id: string, instructions = '', by?: Requester, auto?: AutoCompaction): string {
    const s = this.get(id);
    // A worker compacts only by itself, FF Factory's automatic compaction (w1469): never on a message.
    if (s.info.kind !== 'orchestrator' && !(s.info.kind === 'worker' && auto)) throw new Error('/compact is for the orchestrators\' chats');
    const marked = noResumeText(s.info);
    if (marked) throw new Error(marked);
    if (!s.compact) throw new Error('this session cannot be compacted from here');
    return s.compact(instructions, by, auto);
  }

  /** Every message kept for session `id`, the ones parked on its Claude pool included, oldest first (w11621). */
  waitingFor(id: string): readonly QueuedSend[] {
    return this.queue.filter((q) => q.id === id);
  }

  /** w11621: mark a worker "do not resume", or clear the mark (undefined): its kept messages then go in order, as any others. */
  setNoResume(id: string, mark: NoResume | undefined) {
    const s = this.get(id);
    if (mark) s.info.noResume = mark;
    else delete s.info.noResume;
    this.store.putSession(s.info);
    this.drainSoon();
  }

  /** Rename a session: one line, at most 80 characters. Returns the stored title. */
  setTitle(id: string, title: string): string {
    const s = this.get(id);
    const t = title.replace(/\s+/g, ' ').trim();
    if (!t) throw new Error('title is empty');
    if (t.length > 80) throw new Error(`title is ${t.length} characters; keep it to 80`);
    s.info.title = t;
    this.store.putSession(s.info);
    return t;
  }

  /** `by`: who asked, in words, for its machine's log of what is deleted with it (w11600). */
  remove(id: string, by?: string) {
    const s = this.get(id);
    s.stop();
    s.dispose?.(by);
    this.sessions.delete(id);
    this.store.removeSession(id);
    // The transcript outlives its session (w859), with no time limit (w11647) unless dataGuard.deleteChats is true.
    if (!this.keepTranscript?.(id)) this.store.deleteTranscript(id);
  }

  /** Whether a removed session's transcript stays: always, unless this portal deletes chats (dataGuard.deleteChats, w11647). Wired by index.ts. */
  keepTranscript?: (sessionId: string) => boolean;

  /**
   * The server is stopping: every process goes (all of them, or those `which` picks), but what each was doing is kept
   * for the next server.
   */
  /**
   * Stop the sessions `which` picks. With none named, every session, and the manager is done: its half-minute drain stops
   * too (w5915: a test's manager drained on after its test ended, into the folder that test had removed, ENOENT).
   */
  stopAll(which?: (s: SessionHandle) => boolean) {
    for (const s of this.sessions.values()) if (!which || which(s)) s.stop(false);
    if (which) return;
    this.done = true;
    clearInterval(this.drainTimer);
  }

  /** Save a session's info after a field was set on it from outside (w1749: its owed compaction). */
  saveInfo(id: string) {
    const s = this.sessions.get(id);
    if (s) this.store.putSession(s.info);
  }

  /** A system line in a session's transcript (w1749: what the automatic compaction's retries did). */
  note(id: string, text: string) {
    if (this.sessions.has(id)) this.store.append(id, { kind: 'system', text });
  }

  /**
   * w9224: deliver a display-only harness notice to a personal orchestrator without waking it: append it straight to
   * the person's chat feed as a plain system line and batch its compact summary into `displayDigest` for the next real
   * turn. Returns false for non-personal sessions so callers can fall back to send().
   */
  deliverDisplayOnly(id: string, displayLine: string, digestLine: string, now = new Date()): boolean {
    const s = this.sessions.get(id);
    if (!s || s.info.kind !== 'orchestrator' || s.info.orchestratorRole !== 'personal') return false;
    this.store.append(id, { kind: 'system', text: displayLine });
    const hhmm = now.toISOString().slice(11, 16) + 'Z';
    const list = [...(s.info.displayDigest ?? [])];
    const last = list.at(-1);
    const repeat = last ? /^\d{2}:\d{2}Z ([\s\S]*?)(?: \(×(\d+)\))?$/.exec(last) : null;
    if (repeat && repeat[1] === digestLine) {
      const count = (Number(repeat[2]) || 1) + 1;
      list[list.length - 1] = `${hhmm} ${digestLine} (×${count})`;
    } else {
      list.push(`${hhmm} ${digestLine}`);
      if (list.length > MAX_DISPLAY_DIGEST) {
        const drop = list.length - MAX_DISPLAY_DIGEST;
        list.splice(0, drop);
        s.info.displayDigestOmitted = (s.info.displayDigestOmitted ?? 0) + drop;
      }
    }
    s.info.displayDigest = list;
    this.store.putSession(s.info);
    return true;
  }
}
