// Both sides of project-orchestrator -> master-orchestrator direct messaging (w10694, shared/masterMessage.ts):
// - MasterOutbox (runs in a project cell): queues outbound messages from a person's project orchestrator, enforces
//   sender-side in-flight, harness-turn, and hourly loop guards, serves POST /internal/master-outbox to the hub, and
//   receives POST /internal/master-reply back into the originating project orchestrator session.
// - MasterInbox (runs at the hub): receives polled outbox messages from cells (and in-process messages from a legacy
//   built-in hub project), independently enforces same-user grant isolation, portal-grant checks, deduplication,
//   in-flight caps, and hourly loop guards, delivers `[from <project> orchestrator <id>]` as a system line to that same
//   person's All projects (master) orchestrator (`portal: true`), polls for its turn to finish, and delivers the reply
//   back to the originating cell (or local session).

import crypto from 'node:crypto';
import type { AskReply } from '../shared/projectAsk.ts';
import {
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
  type MasterOutboxAnswer,
  type MasterReplyBody,
  type OutboxMasterMessage,
} from '../shared/masterMessage.ts';

const HOUR_MS = 3_600_000;
/** Cell-side fallback expiry if the hub never delivers a reply (e.g. hub restart or unreachable). */
const CELL_PENDING_EXPIRE_MS = MASTER_WAIT_MS + 60_000;

export interface MasterOutboxDeps {
  /** Deliver a harness line into a local project orchestrator session (`from: 'system'`). */
  send(session: string, text: string): void;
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
}

/**
 * Cell-side outbox for `message_master` (w10694). Cells never dial the hub: this queues outbound messages for the hub's
 * 5-second `POST /internal/master-outbox` poll, and routes `POST /internal/master-reply` back to the sender session.
 */
export class MasterOutbox {
  readonly boot = crypto.randomUUID();
  private seq = 0;
  private readonly items: OutboxMasterMessage[] = [];
  private readonly pending = new Map<string, PendingCellMessage>();
  private readonly inFlight = new Map<string, number>();
  private readonly hourly = new Map<string, number[]>();
  private readonly harnessCount = new Map<string, number>();
  private readonly d: MasterOutboxDeps;

  constructor(d: MasterOutboxDeps) {
    this.d = d;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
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
    const item: OutboxMasterMessage = {
      seq: ++this.seq,
      id,
      at: now,
      person: a.username,
      message: a.message,
      ...(a.personWords?.trim() ? { personWords: a.personWords } : {}),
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

    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    later(() => this.expire(id), CELL_PENDING_EXPIRE_MS);

    this.d.log?.(`w10694: message_master ${id}: queued for ${a.username}'s All projects orchestrator from session ${key}`);
    return `sent to ${a.displayName}'s All projects (master) orchestrator as ${id}. Its reply comes back as a [master reply ${id}] line once it finishes its turn.`;
  }

  /** Answer POST /internal/master-outbox `{ boot?, after? }` from the hub (same cursor protocol as NoticeLog). */
  answer(body: unknown): MasterOutboxAnswer {
    const b = (body && typeof body === 'object' ? body : {}) as { boot?: unknown; after?: unknown };
    if (typeof b.boot !== 'string') return { boot: this.boot, seq: this.seq, messages: [] };
    const after = b.boot === this.boot && Number.isSafeInteger(b.after) && (b.after as number) >= 0 ? (b.after as number) : 0;
    const messages = this.items.filter((i) => i.seq > after).slice(0, MASTER_OUTBOX_PER_ANSWER);
    return { boot: this.boot, seq: messages.length ? messages[messages.length - 1]!.seq : this.seq, messages };
  }

  /** Handle POST /internal/master-reply from the hub: verify same-user match and deliver reply to sender session. */
  receiveReply(body: MasterReplyBody): { status: number; body: unknown } {
    const p = this.pending.get(body.id);
    if (!p || p.done) return { status: 200, body: { ok: true, ignored: true } };
    if (p.username.toLowerCase() !== body.person.toLowerCase()) {
      return { status: 403, body: { error: 'reply person does not match sender' } };
    }
    this.complete(p, masterReplyLine({ id: body.id, displayName: p.displayName, text: body.text, problem: body.problem }));
    return { status: 200, body: { ok: true } };
  }

  private expire(id: string): void {
    const p = this.pending.get(id);
    if (!p || p.done) return;
    this.d.log?.(`w10694: message_master ${id}: no reply delivered from hub in time`);
    this.complete(
      p,
      masterReplyLine({
        id,
        displayName: p.displayName,
        problem: `No reply arrived from the hub in ${Math.round(CELL_PENDING_EXPIRE_MS / 60_000)} minutes (the hub may have restarted or its master orchestrator is still busy).`,
      }),
    );
  }

  private complete(p: PendingCellMessage, text: string): void {
    p.done = true;
    this.pending.delete(p.id);
    const n = (this.inFlight.get(p.session) ?? 1) - 1;
    if (n > 0) this.inFlight.set(p.session, n);
    else this.inFlight.delete(p.session);
    this.d.send(p.session, text);
  }
}

export interface MasterInboxDeps {
  /** Projects `username` holds a grant to (`projects.tabsFor`). */
  tabs(username: string): { id: string; name: string; builtIn?: boolean }[];
  /** Whether `username` holds the portal grant and therefore has a master (`portal: true`) orchestrator at the hub. */
  holdsPortal(username: string): boolean;
  /** Display name for `username`, or undefined if unknown login. */
  displayName(username: string): string | undefined;
  /** Deliver a system line to `username`'s master (`portal: true`) orchestrator; returns its session id. */
  sendToMaster(username: string, text: string): string;
  /** Read the master orchestrator's reply to message `id` from its transcript. */
  readMasterReply(masterSession: string, id: string): AskReply;
  /** Deliver the reply back to a remote cell (`POST /internal/master-reply`). */
  callCell(project: string, path: string, body: unknown): Promise<{ status: number; body: string }>;
  /** Deliver a harness line into a local session (for legacy built-in hub project orchestrators). */
  sendLocal?: (session: string, text: string) => void;
  now?: () => number;
  later?: (fn: () => void, ms: number) => void;
  log?: (line: string) => void;
}

/**
 * Hub-side receiver for `message_master` (w10694).
 * Independently enforces same-user grant isolation, portal-grant checks, deduplication, in-flight caps, and hourly
 * loop guards on every cell message (never trusting the cell, §4.2 F7), delivers to the same person's master
 * orchestrator as a system line, polls until its turn ends, and posts the reply back.
 */
export class MasterInbox {
  private readonly inFlight = new Map<string, number>();
  private readonly hourly = new Map<string, number[]>();
  private readonly harnessLocal = new Map<string, number>();
  private readonly seen = new Map<string, number>();
  private readonly d: MasterInboxDeps;

  constructor(d: MasterInboxDeps) {
    this.d = d;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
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
    const replyCell = async (body: MasterReplyBody) => {
      try {
        await this.d.callCell(projectId, '/internal/master-reply', body);
      } catch (e) {
        this.d.log?.(`w10694: failed to send master-reply ${msg.id} to ${projectId}: ${(e as Error).message}`);
      }
    };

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

    const displayName = this.d.displayName(msg.person) ?? msg.person;
    const line = masterMessageLine({
      id: msg.id,
      projectId,
      projectName,
      displayName,
      message: msg.message,
      personWords: msg.personWords,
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
    this.pollReply({
      id: msg.id,
      rateKey,
      masterSession,
      until: now + MASTER_WAIT_MS,
      onDone: (res) => void replyCell({ id: msg.id, person: msg.person, ...res }),
    });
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
    });
    const masterSession = this.d.sendToMaster(a.username, line);

    recent.push(now);
    this.hourly.set(rateKey, recent);
    if (a.humanTurn) this.harnessLocal.delete(a.senderSession);
    else this.harnessLocal.set(a.senderSession, (this.harnessLocal.get(a.senderSession) ?? 0) + 1);
    this.inFlight.set(rateKey, (this.inFlight.get(rateKey) ?? 0) + 1);

    this.d.log?.(`w10694: delivered local ${id} from ${a.projectId} (${a.username}) to master orchestrator ${masterSession}`);
    this.pollReply({
      id,
      rateKey,
      masterSession,
      until: now + MASTER_WAIT_MS,
      onDone: (res) => {
        this.d.sendLocal?.(a.senderSession, masterReplyLine({ id, displayName: a.displayName, ...res }));
      },
    });
    return `sent to ${a.displayName}'s All projects (master) orchestrator as ${id}. Its reply comes back as a [master reply ${id}] line once it finishes its turn.`;
  }

  private pollReply(q: {
    id: string;
    rateKey: string;
    masterSession: string;
    until: number;
    onDone: (res: { text?: string; problem?: string }) => void;
  }): void {
    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    const finish = (res: { text?: string; problem?: string }) => {
      this.decInFlight(q.rateKey);
      q.onDone(res);
    };
    const step = () => {
      let reply: AskReply | undefined;
      try {
        reply = this.d.readMasterReply(q.masterSession, q.id);
      } catch {
        reply = undefined;
      }
      if (reply?.done) {
        this.d.log?.(`w10694: master orchestrator replied to ${q.id} (${reply.text.length} characters)`);
        return finish({ text: reply.text || '(an empty reply)' });
      }
      if (this.now() >= q.until) {
        this.d.log?.(`w10694: master orchestrator did not reply to ${q.id} in time`);
        return finish({
          problem: `The All projects orchestrator did not finish a turn on it in ${Math.round(MASTER_WAIT_MS / 60_000)} minutes${reply?.text ? `; what it had said so far: ${reply.text.slice(0, 600)}` : ''}.`,
        });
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
