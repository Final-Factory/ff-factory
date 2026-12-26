// The hub's side of `route_to_project` (w9008, w10807, shared/projectRoute.ts): route one or more parts of a person's
// message from their master ("All projects") orchestrator to the same person's own orchestrator in a target project
// (a cell via POST /internal/route, or the built-in hub project in-process on a legacy non-H4 hub), keep and retry a
// message its cell does not take (w11553, server/keptSends.ts), persist pending
// reply polls to disk so they survive hub restarts/deploys, attach harness-signed `personWords` proof for verified
// human-originated hops, poll for its initial reply and async follow-up turns referencing `id`, and hand them back.

import crypto from 'node:crypto';
import path from 'node:path';
import type { AskReply } from '../shared/projectAsk.ts';
import type { PersonWordsProof } from '../shared/masterMessage.ts';
import {
  ROUTE_FOLLOWUP_MAX,
  ROUTE_FOLLOWUP_WINDOW_MS,
  ROUTE_POLL_MS,
  ROUTE_WAIT_MS,
  routeReplyLine,
  type RouteBody,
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
}

interface PersistedProjectRoutes {
  active: PendingProjectRoute[];
}

export interface ProjectRouteDeps {
  /** w10807: optional data directory for persisting active route reply polls across hub restarts. */
  dataDir?: string;
  /** The projects `username` may open now (projects.tabsFor), the hub's own among them. */
  tabs(username: string): { id: string; name: string; builtIn?: boolean }[];
  /** One signed /internal call to a project's cell (CellProxy.call with `whole`); status 0 when unreachable or no cell. */
  call(project: string, path: string, body: unknown): Promise<{ status: number; body: string }>;
  /** w10807: sign harness-verified human-turn `personWords` with the target cell's shared secret. */
  signPersonWords?: (project: string, a: { id: string; person: string; at: number; personWords: string }) => PersonWordsProof | undefined;
  /** In-process delivery to the built-in hub project's personal orchestrator (legacy non-portal-only hub). */
  localRoute?: (a: { id: string; person: string; message: string; personWords?: string; personWordsVerified?: boolean }) => { status: number; body: unknown };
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
      if (saved && typeof saved === 'object' && Array.isArray(saved.active)) {
        for (const entry of saved.active) {
          if (!entry || typeof entry.id !== 'string' || typeof entry.askerSession !== 'string') continue;
          this.active.set(entry.id, entry);
          if (entry.deliveredSeq === undefined) {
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
    const state: PersistedProjectRoutes = { active: [...this.active.values()] };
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
      return `routed to ${a.displayName}'s own orchestrator in ${p.name} as ${id}. Its reply comes back as a [routed reply ${id}] line once it finishes its turn.`;
    }
    const data: RouteSend = {
      project: { id: p.id, name: p.name },
      username: a.username,
      displayName: a.displayName,
      askerSession: a.askerSession,
      message: a.message,
      ...(trimmedWords ? { personWords: trimmedWords } : {}),
      ...(trimmedWords && a.verifiedPersonWords ? { verified: true } : {}),
    };
    const r = await this.sendToCell(id, now, data);
    if (r.status !== 200) {
      const why = whyNot(r, 'route_to_project');
      if (!this.kept.hasRoom(a.askerSession)) return `not routed to ${p.name}: ${why}. Not kept either: ${KEPT_MAX} messages of yours already wait to be delivered.`;
      this.kept.keep({ id, sender: a.askerSession, since: now, why, data });
      return `NOT delivered to ${p.name} yet: ${why}. The message is kept as ${id} and tried again every ${KEPT_RETRY_MS / 1000} seconds for ${KEEP_MS / 3_600_000} hours, across portal restarts: do not send it again. Nobody in ${p.name} has seen it, so tell ${a.displayName} that. Its reply comes back as a [routed reply ${id}] line once it is delivered and answered; if it never is, a line says so.`;
    }
    this.delivered(id, data);
    return `routed to ${a.displayName}'s own orchestrator in ${p.name} as ${id}. Its reply comes back as a [routed reply ${id}] line once it finishes its turn.`;
  }

  /** One try at the project's cell. `at`: when it was first sent; its words' proof keeps that time, so it ages as it waits. */
  private sendToCell(id: string, at: number, m: RouteSend): Promise<{ status: number; body: string }> {
    const personWordsProof = m.personWords && m.verified ? this.d.signPersonWords?.(m.project.id, { id, person: m.username, at, personWords: m.personWords }) : undefined;
    return this.d.call(m.project.id, '/internal/route', {
      id,
      person: m.username,
      message: m.message,
      ...(m.personWords ? { personWords: m.personWords } : {}),
      ...(personWordsProof ? { personWordsProof } : {}),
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

  private poll(q: PendingProjectRoute) {
    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    const stop = () => {
      this.active.delete(q.id);
      this.save();
    };
    const step = async () => {
      if (!this.active.has(q.id)) return;
      // w11553: routed in-process before its project moved to a cell. What the old chat here says is no answer of that project.
      if (q.local && !this.d.tabs(q.username).some((t) => t.id === q.project.id && t.builtIn)) {
        const waiting = q.deliveredSeq === undefined;
        stop();
        if (!waiting) return;
        this.decInFlight(q.askerSession);
        this.d.send(q.askerSession, routeReplyLine({ id: q.id, project: q.project.name, problem: `${q.project.name} moved to its own portal after this was routed, so its orchestrator there never got it. Route it again if it still matters.` }));
        return;
      }
      // Phase 1: waiting for initial reply turn.
      if (q.deliveredSeq === undefined) {
        let reply: (AskReply & { seq?: number }) | undefined;
        try {
          if (q.local) {
            reply = this.d.localReply?.({ id: q.id, person: q.username });
          } else {
            const r = await this.d.call(q.project.id, '/internal/route-reply', { id: q.id, person: q.username });
            if (r.status === 200) reply = JSON.parse(r.body) as AskReply & { seq?: number };
          }
        } catch {
          reply = undefined;
        }
        if (reply?.done) {
          this.d.log?.(`w9008: route_to_project ${q.id}: ${q.project.id} replied (${reply.text.length} characters)`);
          this.decInFlight(q.askerSession);
          this.d.send(q.askerSession, routeReplyLine({ id: q.id, project: q.project.name, text: reply.text || '(an empty reply)' }));
          const seq = q.local ? this.d.localReplySeq?.({ id: q.id, person: q.username }) : reply.seq;
          const canFollowUp = q.local ? !!this.d.localFollowUp : typeof seq === 'number';
          if (canFollowUp) {
            q.deliveredSeq = seq ?? 0;
            q.followUpUntil = this.now() + ROUTE_FOLLOWUP_WINDOW_MS;
            q.followUpCount = 0;
            this.save();
            later(() => void step(), ROUTE_POLL_MS);
            return;
          }
          stop();
          return;
        }
        if (this.now() >= q.until) {
          this.d.log?.(`w9008: route_to_project ${q.id}: no reply from ${q.project.id} in time`);
          this.decInFlight(q.askerSession);
          stop();
          this.d.send(
            q.askerSession,
            routeReplyLine({
              id: q.id,
              project: q.project.name,
              problem: `Its orchestrator did not finish a turn on it in ${Math.round(ROUTE_WAIT_MS / 60_000)} minutes${reply?.text ? `; what it had said so far: ${reply.text.slice(0, 600)}` : ''}.`,
            }),
          );
          return;
        }
        later(() => void step(), ROUTE_POLL_MS);
        return;
      }

      // Phase 2: watching for async follow-up turns referencing q.id.
      if (this.now() >= (q.followUpUntil ?? 0) || (q.followUpCount ?? 0) >= ROUTE_FOLLOWUP_MAX) {
        stop();
        return;
      }
      let fu: { done: boolean; text: string; seq?: number } | undefined;
      try {
        if (q.local) {
          fu = this.d.localFollowUp?.({ id: q.id, person: q.username, afterSeq: q.deliveredSeq });
        } else {
          const r = await this.d.call(q.project.id, '/internal/route-reply', { id: q.id, person: q.username, afterSeq: q.deliveredSeq });
          if (r.status === 200) fu = JSON.parse(r.body) as { done: boolean; text: string; seq?: number };
        }
      } catch {
        fu = undefined;
      }
      if (fu?.done && fu.text) {
        q.deliveredSeq = fu.seq ?? q.deliveredSeq + 1;
        q.followUpCount = (q.followUpCount ?? 0) + 1;
        this.d.log?.(`w10807: route_to_project ${q.id}: ${q.project.id} sent async follow-up #${q.followUpCount} (${fu.text.length} characters)`);
        this.d.send(q.askerSession, routeReplyLine({ id: q.id, project: q.project.name, text: fu.text, followUp: true }));
        if (q.followUpCount >= ROUTE_FOLLOWUP_MAX) {
          stop();
          return;
        }
        this.save();
      }
      later(() => void step(), ROUTE_POLL_MS);
    };
    later(() => void step(), ROUTE_POLL_MS);
  }
}
