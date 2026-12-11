// The hub's side of `route_to_project` (w9008, shared/projectRoute.ts): route one or more parts of a person's message
// from their master ("All projects") orchestrator to the same person's own orchestrator in a target project (a cell via
// POST /internal/route, or the built-in hub project in-process on a legacy non-H4 hub), then poll for its initial reply
// and hand it back as a `[routed reply <id>]` line.

import crypto from 'node:crypto';
import { HUB_PROJECT } from './auth.ts';
import type { AskReply } from '../shared/projectAsk.ts';
import { ROUTE_POLL_MS, ROUTE_WAIT_MS, routeReplyLine } from '../shared/projectRoute.ts';

export interface ProjectRouteDeps {
  /** The projects `username` may open now (projects.tabsFor), the hub's own among them. */
  tabs(username: string): { id: string; name: string; builtIn?: boolean }[];
  /** One signed /internal call to a project's cell (CellProxy.call with `whole`); status 0 when unreachable or no cell. */
  call(project: string, path: string, body: unknown): Promise<{ status: number; body: string }>;
  /** In-process delivery to the built-in hub project's personal orchestrator (legacy non-portal-only hub). */
  localRoute?: (a: { id: string; person: string; message: string; personWords?: string }) => { status: number; body: unknown };
  /** In-process reply read from the built-in hub project's personal orchestrator. */
  localReply?: (a: { id: string; person: string }) => AskReply;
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
  private readonly d: ProjectRouteDeps;
  constructor(d: ProjectRouteDeps) {
    this.d = d;
  }

  /** Route `message` to `project`; answers immediately how it went, and relays the initial reply when it finishes. */
  async route(a: {
    username: string;
    displayName: string;
    askerSession: string;
    askerPortal: boolean;
    project: string;
    message: string;
    personWords?: string;
  }): Promise<string> {
    const tabs = this.d.tabs(a.username);
    const key = a.project.trim().toLowerCase();
    const p = tabs.find((t) => t.id.toLowerCase() === key || t.name.toLowerCase() === key);
    // Same answer for a project that does not exist and one the person does not hold (w8913 isolation).
    if (!p) {
      return `refused: ${a.displayName} holds no project "${a.project.slice(0, 40)}". Theirs: ${tabs.map((t) => `${t.id} (${t.name})`).join(', ') || 'none'}.`;
    }
    const isBuiltIn = p.builtIn ?? p.id === HUB_PROJECT;
    if (isBuiltIn && !a.askerPortal) {
      return `refused: ${p.name} is this project: handle it directly with your own tools.`;
    }
    if ((this.inFlight.get(a.askerSession) ?? 0) >= ROUTES_IN_FLIGHT) {
      return `refused: ${ROUTES_IN_FLIGHT} routed messages of yours are still waiting for replies; wait for one.`;
    }
    const id = `r${crypto.randomBytes(5).toString('hex')}`;
    const payload = { id, person: a.username, message: a.message, ...(a.personWords?.trim() ? { personWords: a.personWords } : {}) };
    if (isBuiltIn) {
      if (!this.d.localRoute || !this.d.localReply) {
        return `not routed to ${p.name}: local hub routing is not wired.`;
      }
      const r = this.d.localRoute(payload);
      if (r.status !== 200) {
        return `not routed to ${p.name}: refused (${r.status}): ${errorOf(JSON.stringify(r.body))}.`;
      }
      this.inFlight.set(a.askerSession, (this.inFlight.get(a.askerSession) ?? 0) + 1);
      this.d.log?.(`w9008: route_to_project ${id}: ${a.username}'s portal orchestrator ${a.askerSession} routed to built-in ${p.id}`);
      this.poll({ id, project: p, username: a.username, askerSession: a.askerSession, until: this.now() + ROUTE_WAIT_MS, local: true });
      return `routed to ${a.displayName}'s own orchestrator in ${p.name} as ${id}. Its reply comes back as a [routed reply ${id}] line once it finishes its turn.`;
    }
    const r = await this.d.call(p.id, '/internal/route', payload);
    if (r.status !== 200) {
      const why =
        r.status === 0
          ? 'its portal is not answering'
          : r.status === 404
            ? 'its portal runs an older release without route_to_project (it updates with the next deploy)'
            : `it refused (${r.status}): ${errorOf(r.body)}`;
      return `not routed to ${p.name}: ${why}.`;
    }
    this.inFlight.set(a.askerSession, (this.inFlight.get(a.askerSession) ?? 0) + 1);
    this.d.log?.(`w9008: route_to_project ${id}: ${a.username}'s orchestrator ${a.askerSession} routed to ${p.id}`);
    this.poll({ id, project: p, username: a.username, askerSession: a.askerSession, until: this.now() + ROUTE_WAIT_MS, local: false });
    return `routed to ${a.displayName}'s own orchestrator in ${p.name} as ${id}. Its reply comes back as a [routed reply ${id}] line once it finishes its turn.`;
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  private poll(q: { id: string; project: { id: string; name: string }; username: string; askerSession: string; until: number; local: boolean }) {
    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    const finish = (text: string) => {
      const n = (this.inFlight.get(q.askerSession) ?? 1) - 1;
      if (n > 0) this.inFlight.set(q.askerSession, n);
      else this.inFlight.delete(q.askerSession);
      this.d.send(q.askerSession, text);
    };
    const step = async () => {
      let reply: AskReply | undefined;
      try {
        if (q.local) {
          reply = this.d.localReply?.({ id: q.id, person: q.username });
        } else {
          const r = await this.d.call(q.project.id, '/internal/route-reply', { id: q.id, person: q.username });
          if (r.status === 200) reply = JSON.parse(r.body) as AskReply;
        }
      } catch {
        reply = undefined;
      }
      if (reply?.done) {
        this.d.log?.(`w9008: route_to_project ${q.id}: ${q.project.id} replied (${reply.text.length} characters)`);
        return finish(routeReplyLine({ id: q.id, project: q.project.name, text: reply.text || '(an empty reply)' }));
      }
      if (this.now() >= q.until) {
        this.d.log?.(`w9008: route_to_project ${q.id}: no reply from ${q.project.id} in time`);
        return finish(
          routeReplyLine({
            id: q.id,
            project: q.project.name,
            problem: `Its orchestrator did not finish a turn on it in ${Math.round(ROUTE_WAIT_MS / 60_000)} minutes${reply?.text ? `; what it had said so far: ${reply.text.slice(0, 600)}` : ''}.`,
          }),
        );
      }
      later(() => void step(), ROUTE_POLL_MS);
    };
    later(() => void step(), ROUTE_POLL_MS);
  }
}

function errorOf(body: string): string {
  try {
    const v = JSON.parse(body) as { error?: unknown };
    if (typeof v.error === 'string') return v.error.slice(0, 200);
  } catch {
    // not JSON
  }
  return body.slice(0, 200);
}
