// Both sides of project-orchestrator -> master-orchestrator direct messaging (w10694, w10807, shared/masterMessage.ts):
// - MasterOutbox (runs in a project cell): queues outbound messages from a person's project orchestrator, persists
//   pending messages to disk so they survive cell restarts, signs verified human-turn personWords with the cell secret,
//   enforces sender-side in-flight, harness-turn, and hourly loop guards, serves POST /internal/master-outbox to the hub,
//   and receives POST /internal/master-reply (initial + async follow-ups) back into the originating project orchestrator session.
// - MasterInbox (runs at the hub): receives polled outbox messages from cells (and in-process messages from a legacy
//   built-in hub project), persists active reply polls + dedupe state to disk so they survive hub restarts/deploys,
//   verifies signed personWords proofs, independently enforces same-user grant isolation, portal-grant checks,
//   deduplication, in-flight caps, and hourly loop guards, delivers `[from <project> orchestrator <id>]` as a system line
//   to that same person's All projects (master) orchestrator (`portal: true`), polls for its initial turn and async
//   follow-up turns referencing `id`, and delivers replies back to the originating cell (or local session).

import crypto from 'node:crypto';
import path from 'node:path';
import type { AskReply } from '../shared/projectAsk.ts';
import {
  MASTER_FOLLOWUP_MAX,
  MASTER_FOLLOWUP_WINDOW_MS,
  MASTER_HARNESS_LIMIT,
  MASTER_HOURLY_LIMIT,
  MASTER_IN_FLIGHT,
  MASTER_MSG_MAX_AGE_MS,
  MASTER_OUTBOX_MAX,
  MASTER_OUTBOX_PER_ANSWER,
  MASTER_POLL_MS,
  MASTER_WAIT_MS,
  masterMessageLine,
  masterReplyLine,
  personWordsSignedString,
  type MasterOutboxAnswer,
  type MasterReplyBody,
  type OutboxMasterMessage,
  type PersonWordsProof,
} from '../shared/masterMessage.ts';
import { readJsonDurable } from './durable.ts';
import { KeptSends, mayHaveArrived, whyNot, type Attempt } from './keptSends.ts';
import { saveJsonSoon } from './writeLane.ts';

const HOUR_MS = 3_600_000;
/** Cell-side fallback expiry if the hub never delivers a reply (e.g. hub restart or unreachable). */
const CELL_PENDING_EXPIRE_MS = MASTER_WAIT_MS + 60_000;

export const MASTER_OUTBOX_FILE = 'master-outbox.json';
export const MASTER_INBOX_FILE = 'master-inbox.json';
/** w11553: the master's replies a cell has not taken yet. */
export const KEPT_MASTER_REPLIES_FILE = 'master-replies-kept.json';

/** w10807: Sign harness-verified human-turn `personWords` with the shared 64-hex-digit hub-cell secret. */
export function signPersonWordsProof(
  secretHex: string,
  a: { project: string; id: string; person: string; at: number; personWords: string },
): PersonWordsProof {
  const sig = crypto
    .createHmac('sha256', Buffer.from(secretHex, 'hex'))
    .update(personWordsSignedString(a), 'utf8')
    .digest('hex');
  return { v: 1, at: a.at, sig };
}

/** w10807: Verify a harness-signed `personWords` proof against the shared 64-hex-digit hub-cell secret and age bound. */
export function verifyPersonWordsProof(
  secretHex: string,
  a: { project: string; id: string; person: string; personWords: string; proof: PersonWordsProof },
  now = Date.now(),
  maxAgeMs = MASTER_MSG_MAX_AGE_MS,
): boolean {
  if (!/^[0-9a-f]{64}$/.test(secretHex)) return false;
  if (a.proof.v !== 1) return false;
  if (Math.abs(now - a.proof.at) > maxAgeMs) return false;
  const expected = crypto
    .createHmac('sha256', Buffer.from(secretHex, 'hex'))
    .update(personWordsSignedString({ project: a.project, id: a.id, person: a.person, at: a.proof.at, personWords: a.personWords }), 'utf8')
    .digest();
  const got = Buffer.from(a.proof.sig, 'hex');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

export interface MasterOutboxDeps {
  /** w10807: optional data directory for persisting outbox items and pending reply state across cell restarts. */
  dataDir?: string;
  /** Deliver a harness line into a local project orchestrator session (`from: 'system'`). */
  send(session: string, text: string): void;
  /** w10807: sign harness-verified human-turn `personWords` with the cell's shared secret. */
  signPersonWords?: (a: { id: string; person: string; at: number; personWords: string }) => PersonWordsProof | undefined;
  now?: () => number;
  later?: (fn: () => void, ms: number) => void;
  log?: (line: string) => void;
}

interface PendingCellMessage {
  id: string;
  session: string;
  username: string;
  displayName: string;
  at: number;
  done: boolean;
  /** w10807: true once the initial reply was delivered; entry stays open during the async follow-up window. */
  initialDone?: boolean;
  /** w10807: epoch ms when the async follow-up window closes. */
  followUpUntil?: number;
}

interface PersistedOutboxState {
  boot: string;
  seq: number;
  items: OutboxMasterMessage[];
  pending: PendingCellMessage[];
}

/**
 * Cell-side outbox for `message_master` (w10694, w10807). Cells never dial the hub: this queues outbound messages for
 * the hub's 5-second `POST /internal/master-outbox` poll, persists pending state to disk across restarts, and routes
 * `POST /internal/master-reply` (initial + async follow-ups) back to the sender session.
 */
export class MasterOutbox {
  readonly boot: string;
  private seq = 0;
  private readonly items: OutboxMasterMessage[] = [];
  private readonly pending = new Map<string, PendingCellMessage>();
  private readonly inFlight = new Map<string, number>();
  private readonly hourly = new Map<string, number[]>();
  private readonly harnessCount = new Map<string, number>();
  private readonly d: MasterOutboxDeps;
  private readonly file?: string;

  constructor(d: MasterOutboxDeps) {
    this.d = d;
    this.file = d.dataDir ? path.join(d.dataDir, MASTER_OUTBOX_FILE) : undefined;
    let boot: string = crypto.randomUUID();
    if (this.file) {
      const saved = readJsonDurable<PersistedOutboxState>(this.file, { generations: 0 });
      if (saved && typeof saved === 'object') {
        if (typeof saved.boot === 'string' && saved.boot) boot = saved.boot;
        if (Number.isSafeInteger(saved.seq) && saved.seq >= 0) this.seq = saved.seq;
        if (Array.isArray(saved.items)) this.items.push(...saved.items.slice(-MASTER_OUTBOX_MAX));
        if (Array.isArray(saved.pending)) {
          const now = this.now();
          const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
          for (const p of saved.pending) {
            if (!p || typeof p.id !== 'string' || p.done) continue;
            const deadline = p.initialDone ? (p.followUpUntil ?? p.at + MASTER_FOLLOWUP_WINDOW_MS) : p.at + CELL_PENDING_EXPIRE_MS;
            if (now >= deadline) continue;
            this.pending.set(p.id, p);
            if (!p.initialDone) {
              this.inFlight.set(p.session, (this.inFlight.get(p.session) ?? 0) + 1);
            }
            later(() => this.expire(p.id), Math.max(0, deadline - now));
          }
        }
      }
    }
    this.boot = boot;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private save(): void {
    if (!this.file) return;
    const state: PersistedOutboxState = {
      boot: this.boot,
      seq: this.seq,
      items: this.items,
      pending: [...this.pending.values()].filter((p) => !p.done),
    };
    saveJsonSoon(this.file, state, { indent: 2, generations: 0 }, (e) => this.d.log?.(`w10807: could not save MasterOutbox state: ${e.message}`));
  }

  /** Called when the person writes directly in this project chat: resets the harness-turn loop counter. */
  personWrote(sessionId: string): void {
    this.harnessCount.delete(sessionId);
  }

  /** Queue a message from a person's project orchestrator to their All projects (master) orchestrator at the hub. */
  enqueue(a: {
    username: string;
    displayName: string;
    senderSession: string;
    message: string;
    personWords?: string;
    /** w10807: true only when the sending harness verified `personWords` verbatim against a `from: 'human'` message in this turn. */
    verifiedPersonWords?: boolean;
    humanTurn: boolean;
  }): string {
    const now = this.now();
    const key = a.senderSession;

    if ((this.inFlight.get(key) ?? 0) >= MASTER_IN_FLIGHT) {
      return `refused: ${MASTER_IN_FLIGHT} messages to ${a.displayName}'s All projects orchestrator are still waiting for replies; wait for one.`;
    }
    if (!a.humanTurn) {
      const h = this.harnessCount.get(key) ?? 0;
      if (h >= MASTER_HARNESS_LIMIT) {
        return `refused: loop guard — already sent ${MASTER_HARNESS_LIMIT} messages to ${a.displayName}'s All projects orchestrator without ${a.displayName} writing here; wait for ${a.displayName} to write before messaging All projects again.`;
      }
    }
    const recent = (this.hourly.get(key) ?? []).filter((t) => now - t < HOUR_MS);
    if (recent.length >= MASTER_HOURLY_LIMIT) {
      this.hourly.set(key, recent);
      return `refused: rate limit — ${MASTER_HOURLY_LIMIT} messages to ${a.displayName}'s All projects orchestrator in the last hour; wait before sending another.`;
    }

    const id = `m${crypto.randomBytes(5).toString('hex')}`;
    const trimmedWords = a.personWords?.trim() ? a.personWords : undefined;
    const personWordsProof =
      trimmedWords && a.verifiedPersonWords && this.d.signPersonWords
        ? this.d.signPersonWords({ id, person: a.username, at: now, personWords: trimmedWords })
        : undefined;
    const item: OutboxMasterMessage = {
      seq: ++this.seq,
      id,
      at: now,
      person: a.username,
      message: a.message,
      ...(trimmedWords ? { personWords: trimmedWords } : {}),
      ...(personWordsProof ? { personWordsProof } : {}),
    };
    this.items.push(item);
    if (this.items.length > MASTER_OUTBOX_MAX) this.items.splice(0, this.items.length - MASTER_OUTBOX_MAX);

    recent.push(now);
    this.hourly.set(key, recent);
    if (a.humanTurn) this.harnessCount.delete(key);
    else this.harnessCount.set(key, (this.harnessCount.get(key) ?? 0) + 1);

    this.inFlight.set(key, (this.inFlight.get(key) ?? 0) + 1);
    const entry: PendingCellMessage = { id, session: key, username: a.username, displayName: a.displayName, at: now, done: false };
    this.pending.set(id, entry);
    this.save();

    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    later(() => this.expire(id), CELL_PENDING_EXPIRE_MS);

    this.d.log?.(`w10694: message_master ${id}: queued for ${a.username}'s All projects orchestrator from session ${key}`);
    return `sent to ${a.displayName}'s All projects (master) orchestrator as ${id}. Its reply comes back as a [master reply ${id}] line once it finishes its turn.`;
  }

  /** w11674: when the hub last polled this project, or when this portal started (epoch ms). */
  hubHeardAt = Date.now();

  /** Answer POST /internal/master-outbox `{ boot?, after? }` from the hub (same cursor protocol as NoticeLog). */
  answer(body: unknown): MasterOutboxAnswer {
    this.hubHeardAt = this.now();
    const b = (body && typeof body === 'object' ? body : {}) as { boot?: unknown; after?: unknown };
    if (typeof b.boot !== 'string') return { boot: this.boot, seq: this.seq, messages: [] };
    const after = b.boot === this.boot && Number.isSafeInteger(b.after) && (b.after as number) >= 0 ? (b.after as number) : 0;
    const messages = this.items.filter((i) => i.seq > after).slice(0, MASTER_OUTBOX_PER_ANSWER);
    return { boot: this.boot, seq: messages.length ? messages[messages.length - 1]!.seq : this.seq, messages };
  }

  /** Handle POST /internal/master-reply from the hub: verify same-user match and deliver initial or async follow-up reply. */
  receiveReply(body: MasterReplyBody): { status: number; body: unknown } {
    const p = this.pending.get(body.id);
    if (!p || p.done) return { status: 200, body: { ok: true, ignored: true } };
    if (p.username.toLowerCase() !== body.person.toLowerCase()) {
      return { status: 403, body: { error: 'reply person does not match sender' } };
    }
    if (body.followUp) {
      if (p.followUpUntil && this.now() > p.followUpUntil) {
        this.pending.delete(p.id);
        this.save();
        return { status: 200, body: { ok: true, ignored: true } };
      }
      this.d.send(p.session, masterReplyLine({ id: body.id, displayName: p.displayName, text: body.text, problem: body.problem, followUp: true }));
      return { status: 200, body: { ok: true } };
    }
    if (p.initialDone) return { status: 200, body: { ok: true, ignored: true } };
    this.deliverInitial(p, masterReplyLine({ id: body.id, displayName: p.displayName, text: body.text, problem: body.problem }), !body.problem);
    return { status: 200, body: { ok: true } };
  }

  private expire(id: string): void {
    const p = this.pending.get(id);
    if (!p || p.done) return;
    if (p.initialDone) {
      // Follow-up window closed; clean up silently.
      if (p.followUpUntil && this.now() < p.followUpUntil) return;
      p.done = true;
      this.pending.delete(p.id);
      this.save();
      return;
    }
    this.d.log?.(`w10694: message_master ${id}: no reply delivered from hub in time`);
    this.deliverInitial(
      p,
      masterReplyLine({
        id,
        displayName: p.displayName,
        problem: `No reply arrived from the hub in ${Math.round(CELL_PENDING_EXPIRE_MS / 60_000)} minutes (the hub may have restarted or its master orchestrator is still busy).`,
      }),
      false,
    );
  }

  private deliverInitial(p: PendingCellMessage, text: string, keepForFollowUp: boolean): void {
    p.initialDone = true;
    const n = (this.inFlight.get(p.session) ?? 1) - 1;
    if (n > 0) this.inFlight.set(p.session, n);
    else this.inFlight.delete(p.session);
    if (keepForFollowUp) {
      p.followUpUntil = this.now() + MASTER_FOLLOWUP_WINDOW_MS;
      const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
      later(() => this.expire(p.id), MASTER_FOLLOWUP_WINDOW_MS);
    } else {
      p.done = true;
      this.pending.delete(p.id);
    }
    this.save();
    this.d.send(p.session, text);
  }
}

export interface PendingMasterPoll {
  id: string;
  rateKey: string;
  masterSession: string;
  until: number;
  kind: 'cell' | 'local';
  projectId?: string;
  person: string;
  senderSession?: string;
  displayName?: string;
  /** w10807: once the initial reply is delivered, tracks the last delivered transcript result seq for async follow-ups. */
  deliveredSeq?: number;
  followUpUntil?: number;
  followUpCount?: number;
}

interface PersistedInboxState {
  active: PendingMasterPoll[];
  seen: [string, number][];
}

export interface MasterInboxDeps {
  /** w10807: optional data directory for persisting active reply polls and dedupe state across hub restarts. */
  dataDir?: string;
  /** Projects `username` holds a grant to (`projects.tabsFor`). */
  tabs(username: string): { id: string; name: string; builtIn?: boolean }[];
  /** Whether `username` holds the portal grant and therefore has a master (`portal: true`) orchestrator at the hub. */
  holdsPortal(username: string): boolean;
  /** Display name for `username`, or undefined if unknown login. */
  displayName(username: string): string | undefined;
  /** Deliver a system line to `username`'s master (`portal: true`) orchestrator; returns its session id. */
  sendToMaster(username: string, text: string): string;
  /** Read the master orchestrator's initial reply to message `id` from its transcript. */
  readMasterReply(masterSession: string, id: string): AskReply;
  /** w10807: read the transcript `seq` of the first `result` event for message `id` (for async follow-up polling). */
  readMasterReplySeq?: (masterSession: string, id: string) => number | undefined;
  /** w10807: read the next completed async follow-up turn referencing `id` after `afterSeq`. */
  readMasterFollowUp?: (masterSession: string, id: string, afterSeq: number) => { done: boolean; text: string; seq?: number };
  /** w10807: verify a cell's signed `personWords` proof using that cell's shared secret. */
  verifyPersonWords?: (projectId: string, a: { id: string; person: string; personWords: string; proof: PersonWordsProof }) => boolean;
  /** Deliver the reply back to a remote cell (`POST /internal/master-reply`). */
  callCell(project: string, path: string, body: unknown): Promise<{ status: number; body: string }>;
  /** Deliver a harness line into a local session (for legacy built-in hub project orchestrators). */
  sendLocal?: (session: string, text: string) => void;
  now?: () => number;
  later?: (fn: () => void, ms: number) => void;
  log?: (line: string) => void;
}

/**
 * Hub-side receiver for `message_master` (w10694, w10807).
 * Persists active reply polls and dedupe keys to disk so in-flight replies survive hub restarts/deploys,
 * verifies harness-signed `personWords` proofs, independently enforces same-user grant isolation, portal-grant checks,
 * deduplication, in-flight caps, and hourly loop guards on every cell message (never trusting the cell, §4.2 F7),
 * delivers to the same person's master orchestrator as a system line, polls until its turn ends (and watches for
 * async follow-up turns referencing `id`), and posts replies back.
 */
export class MasterInbox {
  private readonly inFlight = new Map<string, number>();
  private readonly hourly = new Map<string, number[]>();
  private readonly harnessLocal = new Map<string, number>();
  private readonly seen = new Map<string, number>();
  private readonly active = new Map<string, PendingMasterPoll>();
  private readonly keptReplies: KeptSends<{ projectId: string; body: MasterReplyBody }>;
  private readonly d: MasterInboxDeps;
  private readonly file?: string;

  constructor(d: MasterInboxDeps) {
    this.d = d;
    this.keptReplies = new KeptSends({
      dataDir: d.dataDir,
      file: KEPT_MASTER_REPLIES_FILE,
      // The cell tells its sender by itself when no reply came in CELL_PENDING_EXPIRE_MS, and ignores a later one.
      keepMs: CELL_PENDING_EXPIRE_MS,
      attempt: (k) => this.tryReply(k.data),
      onSent: () => {},
      onGivenUp: () => {},
      now: d.now,
      later: d.later,
      log: d.log,
    });
    this.file = d.dataDir ? path.join(d.dataDir, MASTER_INBOX_FILE) : undefined;
    if (this.file) {
      const saved = readJsonDurable<PersistedInboxState>(this.file, { generations: 0 });
      if (saved && typeof saved === 'object') {
        const now = this.now();
        if (Array.isArray(saved.seen)) {
          for (const [k, at] of saved.seen) {
            if (typeof k === 'string' && typeof at === 'number' && now - at <= MASTER_MSG_MAX_AGE_MS * 2) {
              this.seen.set(k, at);
            }
          }
        }
        if (Array.isArray(saved.active)) {
          for (const entry of saved.active) {
            if (!entry || typeof entry.id !== 'string' || typeof entry.masterSession !== 'string') continue;
            this.active.set(entry.id, entry);
            if (entry.deliveredSeq === undefined) {
              this.inFlight.set(entry.rateKey, (this.inFlight.get(entry.rateKey) ?? 0) + 1);
            }
            this.d.log?.(`w10807: resumed MasterInbox poll for ${entry.id} (${entry.kind}${entry.deliveredSeq !== undefined ? ', follow-up watch' : ''})`);
            this.pollReply(entry);
          }
        }
      }
    }
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private save(): void {
    if (!this.file) return;
    const now = this.now();
    const seen = [...this.seen.entries()].filter(([, at]) => now - at <= MASTER_MSG_MAX_AGE_MS * 2);
    const state: PersistedInboxState = {
      active: [...this.active.values()],
      seen,
    };
    saveJsonSoon(this.file, state, { indent: 2, generations: 0 }, (e) => this.d.log?.(`w10807: could not save MasterInbox state: ${e.message}`));
  }

  /** Reset local harness-turn loop counter when the person writes in a local built-in project chat. */
  personWroteLocal(sessionId: string): void {
    this.harnessLocal.delete(sessionId);
  }

  /** Handle one message polled from cell `projectId` (`POST /internal/master-outbox`). */
  async receiveFromCell(projectId: string, projectName: string, msg: OutboxMasterMessage): Promise<void> {
    const now = this.now();
    this.sweepSeen(now);
    const dedupeKey = `${projectId}:${msg.id}`;
    if (this.seen.has(dedupeKey)) return;
    this.seen.set(dedupeKey, now);

    // Drop stale backlog messages on first sight (same policy as cell notices).
    if (now - msg.at > MASTER_MSG_MAX_AGE_MS) return;

    const person = msg.person.toLowerCase();
    const replyCell = async (body: MasterReplyBody) => this.replyToCell(projectId, body);

    // Strict same-user grant isolation: person must hold a grant to THIS cell AND hold the portal grant at the hub.
    const tabs = this.d.tabs(msg.person);
    if (!tabs.some((t) => t.id.toLowerCase() === projectId.toLowerCase())) {
      this.d.log?.(`w10694: refused ${msg.id} from ${projectId} for ${msg.person}: no grant to ${projectId}`);
      await replyCell({ id: msg.id, person: msg.person, problem: `${msg.person} holds no grant to project ${projectId}.` });
      return;
    }
    if (!this.d.holdsPortal(msg.person)) {
      this.d.log?.(`w10694: refused ${msg.id} from ${projectId} for ${msg.person}: no All projects orchestrator`);
      await replyCell({ id: msg.id, person: msg.person, problem: `${msg.person} has no All projects (master) orchestrator at the hub.` });
      return;
    }

    const rateKey = `${projectId.toLowerCase()}:${person}`;
    if ((this.inFlight.get(rateKey) ?? 0) >= MASTER_IN_FLIGHT) {
      await replyCell({
        id: msg.id,
        person: msg.person,
        problem: `rate limit: ${MASTER_IN_FLIGHT} messages from ${projectName} for ${msg.person} are already in flight.`,
      });
      return;
    }
    const recent = (this.hourly.get(rateKey) ?? []).filter((t) => now - t < HOUR_MS);
    if (recent.length >= MASTER_HOURLY_LIMIT) {
      this.hourly.set(rateKey, recent);
      await replyCell({
        id: msg.id,
        person: msg.person,
        problem: `loop guard: ${MASTER_HOURLY_LIMIT} messages from ${projectName} for ${msg.person} in the last hour.`,
      });
      return;
    }

    recent.push(now);
    this.hourly.set(rateKey, recent);
    this.inFlight.set(rateKey, (this.inFlight.get(rateKey) ?? 0) + 1);

    const personWordsVerified = !!(
      msg.personWords?.trim() &&
      msg.personWordsProof &&
      this.d.verifyPersonWords?.(projectId, {
        id: msg.id,
        person: msg.person,
        personWords: msg.personWords,
        proof: msg.personWordsProof,
      })
    );

    const displayName = this.d.displayName(msg.person) ?? msg.person;
    const line = masterMessageLine({
      id: msg.id,
      projectId,
      projectName,
      displayName,
      message: msg.message,
      personWords: msg.personWords,
      personWordsVerified,
    });
    let masterSession: string;
    try {
      masterSession = this.d.sendToMaster(msg.person, line);
    } catch (e) {
      this.decInFlight(rateKey);
      await replyCell({ id: msg.id, person: msg.person, problem: `could not deliver to All projects orchestrator: ${(e as Error).message}` });
      return;
    }

    this.d.log?.(`w10694: delivered ${msg.id} from ${projectId} (${msg.person}) to master orchestrator ${masterSession}`);
    const entry: PendingMasterPoll = {
      id: msg.id,
      rateKey,
      masterSession,
      until: now + MASTER_WAIT_MS,
      kind: 'cell',
      projectId,
      person: msg.person,
    };
    this.active.set(entry.id, entry);
    this.save();
    this.pollReply(entry);
  }

  /**
   * In-process path for a legacy non-portal-only hub where a built-in project orchestrator (`portal: false`) messages
   * the same person's master orchestrator (`portal: true`) in the same process.
   */
  sendLocalToMaster(a: {
    projectId: string;
    projectName: string;
    username: string;
    displayName: string;
    senderSession: string;
    message: string;
    personWords?: string;
    verifiedPersonWords?: boolean;
    humanTurn: boolean;
  }): string {
    if (!this.d.holdsPortal(a.username)) {
      return `refused: ${a.displayName} has no All projects (master) orchestrator at the hub.`;
    }
    const now = this.now();
    const rateKey = `local:${a.username.toLowerCase()}`;
    if ((this.inFlight.get(rateKey) ?? 0) >= MASTER_IN_FLIGHT) {
      return `refused: ${MASTER_IN_FLIGHT} messages to ${a.displayName}'s All projects orchestrator are still waiting for replies; wait for one.`;
    }
    if (!a.humanTurn) {
      const h = this.harnessLocal.get(a.senderSession) ?? 0;
      if (h >= MASTER_HARNESS_LIMIT) {
        return `refused: loop guard — already sent ${MASTER_HARNESS_LIMIT} messages to ${a.displayName}'s All projects orchestrator without ${a.displayName} writing here; wait for ${a.displayName} to write before messaging All projects again.`;
      }
    }
    const recent = (this.hourly.get(rateKey) ?? []).filter((t) => now - t < HOUR_MS);
    if (recent.length >= MASTER_HOURLY_LIMIT) {
      this.hourly.set(rateKey, recent);
      return `refused: rate limit — ${MASTER_HOURLY_LIMIT} messages to ${a.displayName}'s All projects orchestrator in the last hour; wait before sending another.`;
    }

    const id = `m${crypto.randomBytes(5).toString('hex')}`;
    const line = masterMessageLine({
      id,
      projectId: a.projectId,
      projectName: a.projectName,
      displayName: a.displayName,
      message: a.message,
      personWords: a.personWords,
      personWordsVerified: !!(a.personWords?.trim() && a.verifiedPersonWords),
    });
    const masterSession = this.d.sendToMaster(a.username, line);

    recent.push(now);
    this.hourly.set(rateKey, recent);
    if (a.humanTurn) this.harnessLocal.delete(a.senderSession);
    else this.harnessLocal.set(a.senderSession, (this.harnessLocal.get(a.senderSession) ?? 0) + 1);
    this.inFlight.set(rateKey, (this.inFlight.get(rateKey) ?? 0) + 1);

    this.d.log?.(`w10694: delivered local ${id} from ${a.projectId} (${a.username}) to master orchestrator ${masterSession}`);
    const entry: PendingMasterPoll = {
      id,
      rateKey,
      masterSession,
      until: now + MASTER_WAIT_MS,
      kind: 'local',
      person: a.username,
      senderSession: a.senderSession,
      displayName: a.displayName,
    };
    this.active.set(entry.id, entry);
    this.save();
    this.pollReply(entry);
    return `sent to ${a.displayName}'s All projects (master) orchestrator as ${id}. Its reply comes back as a [master reply ${id}] line once it finishes its turn.`;
  }

  /** w11553: a reply its cell does not take (down, restarting) is kept and tried again, never dropped unsaid. */
  private replyToCell(projectId: string, body: MasterReplyBody): void {
    const data = { projectId, body };
    void this.tryReply(data).then((r) => {
      if (r.ok) return;
      if (r.final) this.d.log?.(`w11553: master-reply ${body.id} not taken by ${projectId}: ${r.why}`);
      else this.keptReplies.keep({ id: `${body.id}#${crypto.randomBytes(3).toString('hex')}`, sender: projectId, since: this.now(), why: r.why, data });
    });
  }

  private async tryReply(m: { projectId: string; body: MasterReplyBody }): Promise<Attempt> {
    try {
      const r = await this.d.callCell(m.projectId, '/internal/master-reply', m.body);
      // A 4xx is the cell's own answer about this reply (not its sender's): trying again changes nothing.
      return r.status === 200 ? { ok: true } : { ok: false, why: whyNot(r, 'message_master'), final: !mayHaveArrived(r.status) };
    } catch (e) {
      return { ok: false, why: (e as Error).message };
    }
  }

  private deliver(entry: PendingMasterPoll, res: { text?: string; problem?: string; followUp?: boolean }): void {
    if (entry.kind === 'cell' && entry.projectId) {
      this.replyToCell(entry.projectId, {
        id: entry.id,
        person: entry.person,
        ...(res.text !== undefined ? { text: res.text } : {}),
        ...(res.problem !== undefined ? { problem: res.problem } : {}),
        ...(res.followUp ? { followUp: true } : {}),
      });
    } else if (entry.kind === 'local' && entry.senderSession) {
      this.d.sendLocal?.(
        entry.senderSession,
        masterReplyLine({
          id: entry.id,
          displayName: entry.displayName ?? entry.person,
          text: res.text,
          problem: res.problem,
          followUp: res.followUp,
        }),
      );
    }
  }

  private pollReply(q: PendingMasterPoll): void {
    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    const stop = () => {
      this.active.delete(q.id);
      this.save();
    };
    const step = () => {
      if (!this.active.has(q.id)) return;
      // Phase 1: waiting for initial reply turn.
      if (q.deliveredSeq === undefined) {
        let reply: AskReply | undefined;
        try {
          reply = this.d.readMasterReply(q.masterSession, q.id);
        } catch {
          reply = undefined;
        }
        if (reply?.done) {
          this.d.log?.(`w10694: master orchestrator replied to ${q.id} (${reply.text.length} characters)`);
          this.decInFlight(q.rateKey);
          this.deliver(q, { text: reply.text || '(an empty reply)' });
          if (this.d.readMasterFollowUp) {
            let seq: number | undefined;
            try {
              seq = this.d.readMasterReplySeq?.(q.masterSession, q.id);
            } catch {
              seq = undefined;
            }
            q.deliveredSeq = seq ?? 0;
            q.followUpUntil = this.now() + MASTER_FOLLOWUP_WINDOW_MS;
            q.followUpCount = 0;
            this.save();
            later(step, MASTER_POLL_MS);
            return;
          }
          stop();
          return;
        }
        if (this.now() >= q.until) {
          this.d.log?.(`w10694: master orchestrator did not reply to ${q.id} in time`);
          this.decInFlight(q.rateKey);
          stop();
          this.deliver(q, {
            problem: `The All projects orchestrator did not finish a turn on it in ${Math.round(MASTER_WAIT_MS / 60_000)} minutes${reply?.text ? `; what it had said so far: ${reply.text.slice(0, 600)}` : ''}.`,
          });
          return;
        }
        later(step, MASTER_POLL_MS);
        return;
      }

      // Phase 2: watching for async follow-up turns referencing q.id.
      if (!this.d.readMasterFollowUp || this.now() >= (q.followUpUntil ?? 0) || (q.followUpCount ?? 0) >= MASTER_FOLLOWUP_MAX) {
        stop();
        return;
      }
      let fu: { done: boolean; text: string; seq?: number } | undefined;
      try {
        fu = this.d.readMasterFollowUp(q.masterSession, q.id, q.deliveredSeq);
      } catch {
        fu = undefined;
      }
      if (fu?.done && fu.text) {
        q.deliveredSeq = fu.seq ?? q.deliveredSeq + 1;
        q.followUpCount = (q.followUpCount ?? 0) + 1;
        this.d.log?.(`w10807: master orchestrator sent async follow-up #${q.followUpCount} for ${q.id} (${fu.text.length} characters)`);
        this.deliver(q, { text: fu.text, followUp: true });
        if (q.followUpCount >= MASTER_FOLLOWUP_MAX) {
          stop();
          return;
        }
        this.save();
      }
      later(step, MASTER_POLL_MS);
    };
    later(step, MASTER_POLL_MS);
  }

  private decInFlight(key: string): void {
    const n = (this.inFlight.get(key) ?? 1) - 1;
    if (n > 0) this.inFlight.set(key, n);
    else this.inFlight.delete(key);
  }

  private sweepSeen(now: number): void {
    if (this.seen.size < 200) return;
    for (const [k, at] of this.seen) if (now - at > MASTER_MSG_MAX_AGE_MS * 2) this.seen.delete(k);
  }
}
