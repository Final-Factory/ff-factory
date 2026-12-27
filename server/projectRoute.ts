// The hub's side of `route_to_project` (w9008, w10807, shared/projectRoute.ts): route one or more parts of a person's
// message from their master ("All projects") orchestrator to the same person's own orchestrator in a target project
// (a cell via POST /internal/route, or the built-in hub project in-process on a legacy non-H4 hub), keep and retry a
// message its cell does not take (w11553, server/keptSends.ts), persist pending
// reply polls to disk so they survive hub restarts/deploys, attach harness-signed `personWords` proof for verified
// human-originated hops, poll for its initial reply and async follow-up turns referencing `id`, and hand them back.
// One turn of the target orchestrator often answers several routed messages: everything open between one asker and one
// project (a lane) is read together, and the turn is handed back once, naming every id it answers (w11599). A first reply
// that takes longer than the wait, and a turn that names only closed threads, still arrive for ROUTE_LATE_MS, read slowly.

import crypto from 'node:crypto';
import path from 'node:path';
import type { AskReply } from '../shared/projectAsk.ts';
import type { PersonWordsProof } from '../shared/masterMessage.ts';
import {
  ROUTE_CLOSED_MAX,
  ROUTE_CLOSED_POLL_MS,
  ROUTE_FOLLOWUP_MAX,
  ROUTE_FOLLOWUP_WINDOW_MS,
  ROUTE_LATE_MS,
  ROUTE_LATE_POLL_MS,
  ROUTE_POLL_MS,
  ROUTE_THREAD_MAX,
  ROUTE_WAIT_MS,
  routeNoAnswer,
  routeReplyLine,
  type RouteBody,
  type WroteProof,
  wroteSignedString,
} from '../shared/projectRoute.ts';
import { readJsonDurable } from './durable.ts';
import { errorOf, KEEP_MS, KEPT_MAX, KEPT_RETRY_MS, KeptSends, mayHaveArrived, whyNot, type Attempt, type Kept } from './keptSends.ts';
import { verifyPersonWordsProof } from './masterMessage.ts';
import { saveJsonSoon } from './writeLane.ts';

export const PROJECT_ROUTES_FILE = 'project-routes.json';
/** w11553: routed messages whose cell has not taken them yet. */
export const KEPT_ROUTES_FILE = 'project-routes-kept.json';

/** w11585: whether the hub's signature shows that the person wrote a routed message's `personWords`, for this project. */
export function routeWordsVerified(secret: string | undefined, project: string | undefined, b: RouteBody, now = Date.now()): boolean {
  if (!secret || !project || !b.personWords?.trim() || !b.personWordsProof) return false;
  return verifyPersonWordsProof(secret, { project, id: b.id, person: b.person, personWords: b.personWords, proof: b.personWordsProof }, now);
}

const wroteMac = (secretHex: string, a: Parameters<typeof wroteSignedString>[0]) =>
  crypto.createHmac('sha256', Buffer.from(secretHex, 'hex')).update(wroteSignedString(a), 'utf8').digest();

/** w11674: the hub's signed word on when the person wrote `personWords` (shared/projectRoute.ts WroteProof). */
export function signWrote(secretHex: string, a: { project: string; id: string; person: string; wrote: number; personWords: string }): WroteProof {
  return { v: 1, wrote: a.wrote, sig: wroteMac(secretHex, a).toString('hex') };
}

/** How far ahead of this portal's clock the hub's may be. */
const CLOCK_SKEW_MS = 60_000;

/** w11674: when the person wrote a routed message's `personWords`, by the hub's signature for this project; else undefined. */
export function routeWordsWrote(secret: string | undefined, project: string | undefined, b: RouteBody, now = Date.now()): number | undefined {
  const p = b.personWordsWrote;
  if (!secret || !/^[0-9a-f]{64}$/.test(secret) || !project || !b.personWords?.trim() || !p || p.wrote > now + CLOCK_SKEW_MS) return undefined;
  const expected = wroteMac(secret, { project, id: b.id, person: b.person, wrote: p.wrote, personWords: b.personWords });
  const got = Buffer.from(p.sig, 'hex');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected) ? p.wrote : undefined;
}

/** A routed message, as it is kept while its cell does not take it. */
interface RouteSend {
  project: { id: string; name: string };
  username: string;
  displayName: string;
  askerSession: string;
  message: string;
  personWords?: string;
  /** The sending harness verified `personWords` against the person's own message. */
  verified?: boolean;
  /** w11674: when the person wrote `personWords`, as the sending harness found them in a message of theirs (epoch ms). */
  wrote?: number;
}

export interface PendingProjectRoute {
  id: string;
  project: { id: string; name: string };
  username: string;
  askerSession: string;
  until: number;
  local: boolean;
  /** w10807: once the initial reply is delivered, tracks the last delivered transcript result seq for async follow-ups. */
  deliveredSeq?: number;
  followUpUntil?: number;
  followUpCount?: number;
  /** w11599: "no reply yet" was said at `until`; its reply is still watched for, and it no longer counts as in flight. */
  late?: boolean;
  /** w11599: the thread closed then. Only a turn whose own text names it, and that answers no open one, is still handed back. */
  closedAt?: number;
}

/** w11599: a reply already handed to an asker, so that a copy of it (another id's, or after a restart) is known. */
interface HandedReply {
  lane: string;
  at: number;
  /** The `result` event that ended the turn; a cell older than w10807 sends none. */
  seq?: number;
  text: string;
  /** The routed messages its line named. */
  ids: string[];
}

interface PersistedProjectRoutes {
  active: PendingProjectRoute[];
  handed?: HandedReply[];
}

/** One turn found for one routed message. */
interface FoundTurn {
  q: PendingProjectRoute;
  initial: boolean;
  seq?: number;
  text: string;
}

/** How long, and how many, handed replies are remembered: longer than a late or closed thread is watched. */
const HANDED_KEEP_MS = ROUTE_LATE_MS + 2 * 60 * 60_000;
const HANDED_MAX = 60;

const laneOf = (q: PendingProjectRoute) => JSON.stringify([q.askerSession, q.username, q.project.id, q.local]);

export interface ProjectRouteDeps {
  /** w10807: optional data directory for persisting active route reply polls across hub restarts. */
  dataDir?: string;
  /** The projects `username` may open now (projects.tabsFor), the hub's own among them. */
  tabs(username: string): { id: string; name: string; builtIn?: boolean }[];
  /** One signed /internal call to a project's cell (CellProxy.call with `whole`); status 0 when unreachable or no cell. */
  call(project: string, path: string, body: unknown): Promise<{ status: number; body: string }>;
  /** w10807: sign harness-verified human-turn `personWords` with the target cell's shared secret. */
  signPersonWords?: (project: string, a: { id: string; person: string; at: number; personWords: string }) => PersonWordsProof | undefined;
  /** w11674: sign when the person wrote `personWords`, with the target cell's shared secret. */
  signWrote?: (project: string, a: { id: string; person: string; wrote: number; personWords: string }) => WroteProof | undefined;
  /** In-process delivery to the built-in hub project's personal orchestrator (legacy non-portal-only hub). */
  localRoute?: (a: { id: string; person: string; message: string; personWords?: string; personWordsVerified?: boolean; wrote?: number }) => { status: number; body: unknown };
  /** In-process reply read from the built-in hub project's personal orchestrator. */
  localReply?: (a: { id: string; person: string }) => AskReply;
  /** w10807: in-process initial reply seq for built-in hub project follow-up polling. */
  localReplySeq?: (a: { id: string; person: string }) => number | undefined;
  /** w10807: in-process async follow-up read for built-in hub project. */
  localFollowUp?: (a: { id: string; person: string; afterSeq: number }) => { done: boolean; text: string; seq?: number };
  /** A harness line into a session (sessions.send from 'system'). */
  send(session: string, text: string): void;
  now?: () => number;
  /** setTimeout, replaceable in tests. */
  later?: (fn: () => void, ms: number) => void;
  log?: (line: string) => void;
}

/** At most this many routed messages in flight per asker: prevents a looping orchestrator from flooding cells. */
export const ROUTES_IN_FLIGHT = 6;

export class ProjectRoutes {
  private readonly inFlight = new Map<string, number>();
  private readonly active = new Map<string, PendingProjectRoute>();
  /** Lanes with a poll scheduled or running (w11599). */
  private readonly polling = new Set<string>();
  /** When a late or closed thread is read next; none: at the lane's next step. */
  private readonly readAt = new Map<string, number>();
  private handed: HandedReply[] = [];
  private readonly d: ProjectRouteDeps;
  private readonly file?: string;
  private readonly kept: KeptSends<RouteSend>;

  constructor(d: ProjectRouteDeps) {
    this.d = d;
    this.kept = new KeptSends<RouteSend>({
      dataDir: d.dataDir,
      file: KEPT_ROUTES_FILE,
      attempt: (k) => this.retry(k),
      onSent: (k) => this.delivered(k.id, k.data),
      onGivenUp: (k) =>
        d.send(
          k.data.askerSession,
          routeReplyLine({ id: k.id, project: k.data.project.name, problem: `It was NEVER delivered and is no longer kept: ${k.why}. What it said: ${k.data.message.slice(0, 600)}` }),
        ),
      now: d.now,
      later: d.later,
      log: d.log,
    });
    this.file = d.dataDir ? path.join(d.dataDir, PROJECT_ROUTES_FILE) : undefined;
    if (this.file) {
      const saved = readJsonDurable<PersistedProjectRoutes>(this.file, { generations: 0 });
      if (saved && typeof saved === 'object' && Array.isArray(saved.handed)) {
        this.handed = saved.handed.filter((h) => h && typeof h.lane === 'string' && typeof h.text === 'string' && Array.isArray(h.ids));
      }
      if (saved && typeof saved === 'object' && Array.isArray(saved.active)) {
        for (const entry of saved.active) {
          if (!entry || typeof entry.id !== 'string' || typeof entry.askerSession !== 'string') continue;
          this.active.set(entry.id, entry);
          if (entry.deliveredSeq === undefined && !entry.late) {
            this.inFlight.set(entry.askerSession, (this.inFlight.get(entry.askerSession) ?? 0) + 1);
          }
          this.d.log?.(`w10807: resumed ProjectRoutes poll for ${entry.id} (${entry.project.id}${entry.deliveredSeq !== undefined ? ', follow-up watch' : ''})`);
          this.poll(entry);
        }
      }
    }
  }

  private save(): void {
    if (!this.file) return;
    const state: PersistedProjectRoutes = { active: [...this.active.values()], handed: this.handed };
    saveJsonSoon(this.file, state, { indent: 2, generations: 0 }, (e) => this.d.log?.(`w10807: could not save ProjectRoutes state: ${e.message}`));
  }

  /** Route `message` to `project`; answers immediately how it went, and relays the initial reply (and async follow-ups) when they finish. */
  async route(a: {
    username: string;
    displayName: string;
    askerSession: string;
    askerPortal: boolean;
    project: string;
    message: string;
    personWords?: string;
    /** w10807: true only when the sending harness verified `personWords` verbatim against a `from: 'human'` message in this turn. */
    verifiedPersonWords?: boolean;
    /** w11674: when the person wrote `personWords`, found by the sending harness in a message of their own (epoch ms). */
    wordsWrote?: number;
  }): Promise<string> {
    const tabs = this.d.tabs(a.username);
    const key = a.project.trim().toLowerCase();
    const p = tabs.find((t) => t.id.toLowerCase() === key || t.name.toLowerCase() === key);
    // Same answer for a project that does not exist and one the person does not hold (w8913 isolation).
    if (!p) {
      return `refused: ${a.displayName} holds no project "${a.project.slice(0, 40)}". Theirs: ${tabs.map((t) => `${t.id} (${t.name})`).join(', ') || 'none'}.`;
    }
    // Only the project this hub serves itself, never by its id: Final Factory has a cell of its own now (w11553).
    const isBuiltIn = p.builtIn === true;
    if (isBuiltIn && !a.askerPortal) {
      return `refused: ${p.name} is this project: handle it directly with your own tools.`;
    }
    if ((this.inFlight.get(a.askerSession) ?? 0) >= ROUTES_IN_FLIGHT) {
      return `refused: ${ROUTES_IN_FLIGHT} routed messages of yours are still waiting for replies; wait for one.`;
    }
    const now = this.now();
    const id = `r${crypto.randomBytes(5).toString('hex')}`;
    const trimmedWords = a.personWords?.trim() ? a.personWords : undefined;
    const unverified = trimmedWords && !a.verifiedPersonWords && !a.wordsWrote ? ` person_words were NOT verified, so they open no gate there: they are not one verbatim quote of whole sentences, at least 4 words, from a single message ${a.displayName} wrote in this chat in the last 72 hours. Route it again with such a quote if a gate needs their words.` : trimmedWords && !a.wordsWrote ? ` person_words can set a machine hold there, but NOT open a computer's settings: for that they must be whole sentences, at least 4 words, of a message ${a.displayName} wrote in their All projects chat.` : '';
    if (isBuiltIn) {
      if (!this.d.localRoute || !this.d.localReply) {
        return `not routed to ${p.name}: local hub routing is not wired.`;
      }
      const r = this.d.localRoute({
        id,
        person: a.username,
        message: a.message,
        ...(trimmedWords ? { personWords: trimmedWords } : {}),
        ...(trimmedWords && a.verifiedPersonWords ? { personWordsVerified: true } : {}),
        ...(trimmedWords && a.wordsWrote ? { wrote: a.wordsWrote } : {}),
      });
      if (r.status !== 200) {
        return `not routed to ${p.name}: refused (${r.status}): ${errorOf(JSON.stringify(r.body))}.`;
      }
      this.inFlight.set(a.askerSession, (this.inFlight.get(a.askerSession) ?? 0) + 1);
      this.d.log?.(`w9008: route_to_project ${id}: ${a.username}'s portal orchestrator ${a.askerSession} routed to built-in ${p.id}`);
      const entry: PendingProjectRoute = { id, project: { id: p.id, name: p.name }, username: a.username, askerSession: a.askerSession, until: now + ROUTE_WAIT_MS, local: true };
      this.active.set(entry.id, entry);
      this.save();
      this.poll(entry);
      return `routed to ${a.displayName}'s own orchestrator in ${p.name} as ${id}. Its reply comes back as a [routed reply ${id}] line once it finishes its turn.${unverified}`;
    }
    const data: RouteSend = {
      project: { id: p.id, name: p.name },
      username: a.username,
      displayName: a.displayName,
      askerSession: a.askerSession,
      message: a.message,
      ...(trimmedWords ? { personWords: trimmedWords } : {}),
      ...(trimmedWords && a.verifiedPersonWords ? { verified: true } : {}),
      ...(trimmedWords && a.wordsWrote ? { wrote: a.wordsWrote } : {}),
    };
    const r = await this.sendToCell(id, now, data);
    if (r.status !== 200) {
      const why = whyNot(r, 'route_to_project');
      if (!this.kept.hasRoom(a.askerSession)) return `not routed to ${p.name}: ${why}. Not kept either: ${KEPT_MAX} messages of yours already wait to be delivered.`;
      this.kept.keep({ id, sender: a.askerSession, since: now, why, data });
      return `NOT delivered to ${p.name} yet: ${why}. The message is kept as ${id} and tried again every ${KEPT_RETRY_MS / 1000} seconds for ${KEEP_MS / 3_600_000} hours, across portal restarts: do not send it again. Nobody in ${p.name} has seen it, so tell ${a.displayName} that. Its reply comes back as a [routed reply ${id}] line once it is delivered and answered; if it never is, a line says so.${unverified}`;
    }
    this.delivered(id, data);
    return `routed to ${a.displayName}'s own orchestrator in ${p.name} as ${id}. Its reply comes back as a [routed reply ${id}] line once it finishes its turn.${unverified}`;
  }

  /** One try at the project's cell. `at`: when it was first sent; its words' proof keeps that time, so it ages as it waits. */
  private sendToCell(id: string, at: number, m: RouteSend): Promise<{ status: number; body: string }> {
    const personWordsProof = m.personWords && m.verified ? this.d.signPersonWords?.(m.project.id, { id, person: m.username, at, personWords: m.personWords }) : undefined;
    const personWordsWrote = m.personWords && m.wrote ? this.d.signWrote?.(m.project.id, { id, person: m.username, wrote: m.wrote, personWords: m.personWords }) : undefined;
    return this.d.call(m.project.id, '/internal/route', {
      id,
      person: m.username,
      message: m.message,
      ...(m.personWords ? { personWords: m.personWords } : {}),
      ...(personWordsProof ? { personWordsProof } : {}),
      ...(personWordsWrote ? { personWordsWrote } : {}),
    });
  }

  /** The cell has it: watch for the reply. */
  private delivered(id: string, m: RouteSend): void {
    this.inFlight.set(m.askerSession, (this.inFlight.get(m.askerSession) ?? 0) + 1);
    this.d.log?.(`w9008: route_to_project ${id}: ${m.username}'s orchestrator ${m.askerSession} routed to ${m.project.id}`);
    const entry: PendingProjectRoute = { id, project: m.project, username: m.username, askerSession: m.askerSession, until: this.now() + ROUTE_WAIT_MS, local: false };
    this.active.set(entry.id, entry);
    this.save();
    this.poll(entry);
  }

  /** Another try at a kept message (w11553). */
  private async retry(k: Kept<RouteSend>): Promise<Attempt> {
    const m = k.data;
    if (!this.d.tabs(m.username).some((t) => t.id === m.project.id)) return { ok: false, final: true, why: `${m.displayName} no longer holds that project` };
    // An earlier try may have arrived with its answer lost: never deliver it twice.
    const seen = await this.d.call(m.project.id, '/internal/route-reply', { id: k.id, person: m.username });
    if (mayHaveArrived(seen.status)) return { ok: false, why: whyNot(seen, 'route_to_project') };
    if (seen.status === 200 && !(JSON.parse(seen.body) as AskReply).missing) return { ok: true };
    const r = await this.sendToCell(k.id, k.since, m);
    return r.status === 200 ? { ok: true } : { ok: false, why: whyNot(r, 'route_to_project') };
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  private decInFlight(session: string) {
    const n = (this.inFlight.get(session) ?? 1) - 1;
    if (n > 0) this.inFlight.set(session, n);
    else this.inFlight.delete(session);
  }

  /** Watch `q`'s lane, unless it is watched already. */
  private poll(q: PendingProjectRoute) {
    const lane = laneOf(q);
    if (this.polling.has(lane)) return;
    this.polling.add(lane);
    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    const step = async () => {
      try {
        await this.pollLane(lane);
      } catch (e) {
        this.d.log?.(`w11599: a poll for routed replies failed, tried again: ${(e as Error).message}`);
      }
      if (this.laneEntries(lane).length) later(step, ROUTE_POLL_MS);
      else this.polling.delete(lane);
    };
    later(step, ROUTE_POLL_MS);
  }

  /** The lane's open routed messages, oldest first. */
  private laneEntries(lane: string): PendingProjectRoute[] {
    return [...this.active.values()].filter((q) => laneOf(q) === lane);
  }

  /** The turn after `after` that answers `q` (its first reply when `after` is undefined). `answered`: the project could be read. */
  private async read(q: PendingProjectRoute, after: number | undefined): Promise<{ answered: boolean; done?: boolean; text?: string; seq?: number }> {
    try {
      if (q.local) {
        const r = after === undefined ? this.d.localReply?.({ id: q.id, person: q.username }) : this.d.localFollowUp?.({ id: q.id, person: q.username, afterSeq: after });
        if (!r) return { answered: true };
        const seq = after === undefined && r.done ? this.d.localReplySeq?.({ id: q.id, person: q.username }) : (r as { seq?: number }).seq;
        return { answered: true, done: r.done, text: r.text, seq };
      }
      const r = await this.d.call(q.project.id, '/internal/route-reply', { id: q.id, person: q.username, ...(after !== undefined ? { afterSeq: after } : {}) });
      if (r.status !== 200) return { answered: false };
      const b = JSON.parse(r.body) as AskReply & { seq?: number };
      return { answered: true, done: b.done, text: b.text, seq: b.seq };
    } catch {
      return { answered: false };
    }
  }

  private async pollLane(lane: string): Promise<void> {
    const open = this.laneEntries(lane);
    const first = open[0];
    if (!first) return;
    // w11553: routed in-process before its project moved to a cell. What the old chat here says is no answer of that project.
    if (first.local && !this.d.tabs(first.username).some((t) => t.id === first.project.id && t.builtIn)) {
      for (const q of open) {
        this.drop(q);
        if (q.deliveredSeq !== undefined) continue;
        if (!q.late) this.decInFlight(q.askerSession);
        this.d.send(q.askerSession, routeReplyLine({ id: q.id, project: q.project.name, problem: `${q.project.name} moved to its own portal after this was routed, so its orchestrator there never got it. Route it again if it still matters.` }));
      }
      this.save();
      return;
    }

    // Read until a whole pass finds nothing new: a turn that ends during a pass is then found for every id it answers.
    const found: FoundTurn[] = [];
    const slow = (q: PendingProjectRoute) => q.late || q.closedAt !== undefined;
    let due = open.filter((q) => !slow(q) || this.now() >= (this.readAt.get(q.id) ?? 0));
    if (!due.length) return;
    const cursor = new Map(open.map((q) => [q.id, q.deliveredSeq]));
    const answered = new Set<string>();
    const soFar = new Map<string, string>();
    const settled = new Set<string>();
    for (let pass = 0; pass <= ROUTE_FOLLOWUP_MAX; pass++) {
      const asked = due.filter((q) => !settled.has(q.id));
      const got = await Promise.all(asked.map((q) => this.read(q, cursor.get(q.id))));
      let any = false;
      asked.forEach((q, i) => {
        const r = got[i]!;
        const after = cursor.get(q.id);
        if (r.answered) answered.add(q.id);
        if (!r.done) {
          if (after === undefined && r.text) soFar.set(q.id, r.text);
          return;
        }
        any = true;
        found.push({ q, initial: after === undefined, seq: r.seq, text: r.text ?? '' });
        if (after !== undefined) cursor.set(q.id, r.seq ?? after + 1);
        else if (q.local ? this.d.localFollowUp : typeof r.seq === 'number') cursor.set(q.id, r.seq ?? 0);
        else settled.add(q.id);
      });
      if (!any) break;
      due = open; // a turn ended: what it says to the slowly read ones belongs in the same line
    }

    // One turn, one group: by its `result` event, or by its words when the cell names none.
    const turns = new Map<string, FoundTurn[]>();
    for (const f of found) {
      const key = f.seq !== undefined ? `#${f.seq}` : `=${f.text}`;
      turns.set(key, [...(turns.get(key) ?? []), f]);
    }
    const inOrder = [...turns.values()].sort((a, b) => (a[0]!.seq ?? 0) - (b[0]!.seq ?? 0));
    for (const turn of inOrder) this.handBack(lane, turn);

    const now = this.now();
    let changed = found.length > 0;
    for (const q of open) {
      const seq = cursor.get(q.id);
      if (due.includes(q)) this.readAt.set(q.id, now + (q.closedAt !== undefined ? ROUTE_CLOSED_POLL_MS : ROUTE_LATE_POLL_MS));
      if (q.deliveredSeq === undefined && (seq !== undefined || settled.has(q.id))) {
        if (!q.late) this.decInFlight(q.askerSession);
        q.late = undefined;
        q.followUpUntil = now + ROUTE_FOLLOWUP_WINDOW_MS;
        q.followUpCount ??= 0;
      }
      q.deliveredSeq = seq;
      if (settled.has(q.id)) {
        this.drop(q);
      } else if (seq === undefined) {
        if (now < q.until) continue;
        if (q.late) {
          if (!this.over(now, q.until + ROUTE_LATE_MS, answered.has(q.id))) continue;
          this.d.log?.(`w11599: route_to_project ${q.id}: no reply from ${q.project.id} in ${ROUTE_LATE_MS / 3_600_000} hours; no longer watched`);
          this.drop(q);
          changed = true;
          continue;
        }
        this.d.log?.(`w9008: route_to_project ${q.id}: no reply from ${q.project.id} in time; still watched`);
        this.decInFlight(q.askerSession);
        q.late = true;
        changed = true;
        const text = soFar.get(q.id);
        this.d.send(
          q.askerSession,
          routeReplyLine({
            id: q.id,
            project: q.project.name,
            problem: `Its orchestrator did not finish a turn on it in ${Math.round(ROUTE_WAIT_MS / 60_000)} minutes${text ? `; what it had said so far: ${text.slice(0, 600)}` : ''}. This is said once. The reply still comes here by itself if that turn ends within ${ROUTE_LATE_MS / 3_600_000} hours: do not send the message again.`,
          }),
        );
      } else {
        const sent = q.followUpCount ?? 0;
        if (q.closedAt === undefined) {
          if (!this.over(now, q.followUpUntil ?? 0, answered.has(q.id)) && sent < ROUTE_FOLLOWUP_MAX) continue;
          q.closedAt = now;
          this.readAt.set(q.id, now + ROUTE_CLOSED_POLL_MS);
        } else if (this.over(now, q.closedAt + ROUTE_LATE_MS, answered.has(q.id)) || sent >= ROUTE_THREAD_MAX) {
          this.drop(q);
        } else continue;
        changed = true;
      }
    }
    const closed = this.laneEntries(lane).filter((q) => q.closedAt !== undefined);
    for (const q of closed.sort((a, b) => a.closedAt! - b.closedAt!).slice(0, -ROUTE_CLOSED_MAX)) this.drop(q);
    if (changed) this.save();
  }

  /**
   * Whether a watch until `until` ends now: only once it was read to its end, so what came while the hub or the cell was
   * down still arrives; a cell that stays down holds it for one more wait.
   */
  private over(now: number, until: number, answered: boolean): boolean {
    return now >= until && (answered || now >= until + ROUTE_WAIT_MS);
  }

  private drop(q: PendingProjectRoute): void {
    this.active.delete(q.id);
    this.readAt.delete(q.id);
  }

  /** Hand one turn back: once, under the newest routed message it answers, naming the others. */
  private handBack(lane: string, turn: FoundTurn[]): void {
    // An id routed mid-turn has only the end of the turn as its reply; the whole turn holds it.
    const texts: string[] = [];
    for (const f of [...turn].sort((a, b) => b.text.length - a.text.length)) {
      if (!texts.some((t) => t.includes(f.text))) texts.push(f.text);
    }
    const left = new Set(turn);
    for (const text of texts) {
      const of = [...left].filter((f) => text.includes(f.text));
      for (const f of of) left.delete(f);
      this.handText(lane, text, of);
    }
  }

  private handText(lane: string, text: string, turn: FoundTurn[]): void {
    const newestFirst = [...this.active.keys()].reverse();
    const byAge = (a: FoundTurn, b: FoundTurn) => newestFirst.indexOf(a.q.id) - newestFirst.indexOf(b.q.id);
    const replies = turn.filter((f) => f.initial).sort(byAge);
    const open = turn.filter((f) => !f.initial && f.q.closedAt === undefined).sort(byAge);
    // A closed thread collects nothing: it only carries a turn that names it itself and that no open one gets.
    const closed = replies.length || open.length ? [] : turn.filter((f) => f.q.closedAt !== undefined && text.includes(f.q.id)).sort(byAge);
    const followUps = [...open, ...closed];
    const seq = turn[0]!.seq;
    const { project, askerSession } = turn[0]!.q;
    const empty = routeNoAnswer(text);
    // "-" is an orchestrator's way to say nothing: no follow-up. A routed message still learns that its turn ended.
    const named = (empty ? replies : [...replies, ...followUps]).map((f) => f.q.id);
    if (!named.length) return;

    const now = this.now();
    this.handed = this.handed.filter((h) => now - h.at < HANDED_KEEP_MS).slice(-HANDED_MAX);
    const before = this.handed.filter((h) => h.lane === lane);
    const knows = (h: HandedReply, id: string) => h.ids.includes(id) || h.text.includes(id);
    const sameTurn = empty || seq === undefined ? undefined : before.find((h) => h.seq === seq && h.text.includes(text));
    if (sameTurn) {
      this.d.log?.(`w11599: route_to_project ${named.join(', ')}: ${project.id}'s turn ${seq} was handed back already, as ${sameTurn.ids.join(', ')}`);
      const untold = replies.map((f) => f.q.id).filter((id) => !knows(sameTurn, id));
      if (!untold.length) return;
      // Its asker waits for this id's reply, and nothing told it that the text it has is that reply.
      sameTurn.ids.push(...untold);
      this.d.send(askerSession, routeReplyLine({ id: untold[0]!, also: untold.slice(1), project: project.name, sameAs: sameTurn.ids[0] }));
      return;
    }
    // The same words in another turn are a copy only when their line already spoke for every id they answer now.
    if (!empty && before.some((h) => h.text === text && named.every((id) => knows(h, id)))) {
      this.d.log?.(`w11599: route_to_project ${named.join(', ')}: ${project.id} repeated a reply word for word; not handed back again`);
      return;
    }

    this.handed.push({ lane, at: now, ...(seq !== undefined ? { seq } : {}), text, ids: named });
    if (!replies.length) {
      // Only the thread it is delivered to counts it: the older ones it names do not use up their own follow-ups.
      const q = followUps[0]!.q;
      q.followUpCount = (q.followUpCount ?? 0) + 1;
    }
    this.d.log?.(`w9008: route_to_project ${named.join(', ')}: ${project.id} ${replies.length ? 'replied' : 'sent an async follow-up'} (${text.length} characters)`);
    this.d.send(askerSession, routeReplyLine({ id: named[0]!, also: named.slice(1), project: project.name, text: empty ? '(an empty reply)' : text, followUp: !replies.length }));
  }
}
