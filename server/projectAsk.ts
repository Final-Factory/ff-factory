// The hub's side of ask_project (w8936, shared/projectAsk.ts): send a person's orchestrator's question to the same
// person's own orchestrator in one of their project cells, then read the cell for the reply until that orchestrator's turn
// ends, and hand the reply back to the asker as a [project answer] line. The wait lives in this process: a portal restart
// drops it, and the asker is told nothing more (it may ask again).

import crypto from 'node:crypto';
import { HUB_PROJECT } from './auth.ts';
import { ASK_POLL_MS, ASK_WAIT_MS, answerLine, type AskReply } from '../shared/projectAsk.ts';

export interface ProjectAskDeps {
  /** The projects `username` may open now (projects.tabsFor), the hub's own among them. */
  tabs(username: string): { id: string; name: string; builtIn?: boolean }[];
  /** One signed /internal call to a project's cell (CellProxy.call with `whole`); status 0 when it is unreachable or no cell. */
  call(project: string, path: string, body: unknown): Promise<{ status: number; body: string }>;
  /** A harness line into a session (sessions.send from 'system'). */
  send(session: string, text: string): void;
  now?: () => number;
  /** setTimeout, replaceable in tests. */
  later?: (fn: () => void, ms: number) => void;
  log?: (line: string) => void;
}

/** At most this many questions in flight per asker: an orchestrator that loops cannot flood a project. */
export const ASKS_IN_FLIGHT = 4;

export class ProjectAsks {
  private readonly inFlight = new Map<string, number>();
  private readonly d: ProjectAskDeps;
  constructor(d: ProjectAskDeps) {
    this.d = d;
  }

  /** Send the question; answers how it went, at once. The reply comes later through `send`. */
  async ask(a: { username: string; displayName: string; askerSession: string; project: string; question: string }): Promise<string> {
    const tabs = this.d.tabs(a.username);
    const p = tabs.find((t) => t.id === a.project.trim().toLowerCase());
    // The same answer for a project that does not exist and one the person does not hold (w8913: a login learns nothing of
    // a project it is not in).
    if (!p) return `refused: ${a.displayName} holds no project "${a.project.slice(0, 40)}". Theirs: ${tabs.map((t) => `${t.id} (${t.name})`).join(', ')}.`;
    if (p.builtIn ?? p.id === HUB_PROJECT) return `refused: ${p.name} is this project: answer from your own tools.`;
    if ((this.inFlight.get(a.askerSession) ?? 0) >= ASKS_IN_FLIGHT) return `refused: ${ASKS_IN_FLIGHT} questions of yours are still waiting for their answers; wait for one.`;
    const id = `q${crypto.randomBytes(5).toString('hex')}`;
    const r = await this.d.call(p.id, '/internal/ask', { id, person: a.username, question: a.question });
    if (r.status !== 200) {
      const why = r.status === 0 ? 'its portal is not answering' : r.status === 404 ? 'its portal runs an older release without ask_project (it updates with the next deploy)' : `it refused (${r.status}): ${errorOf(r.body)}`;
      return `not sent to ${p.name}: ${why}.`;
    }
    this.inFlight.set(a.askerSession, (this.inFlight.get(a.askerSession) ?? 0) + 1);
    this.d.log?.(`w8936: ask_project ${id}: ${a.username}'s orchestrator ${a.askerSession} asked ${p.id}`);
    this.poll({ id, project: p, username: a.username, askerSession: a.askerSession, until: this.now() + ASK_WAIT_MS });
    return `sent to ${a.displayName}'s own orchestrator in ${p.name} as question ${id}. Its answer comes back as a [project answer ${id}] line, usually within minutes; end your turn now unless you have more to do, and relay it when it comes.`;
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  private poll(q: { id: string; project: { id: string; name: string }; username: string; askerSession: string; until: number }) {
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
        const r = await this.d.call(q.project.id, '/internal/ask-answer', { id: q.id, person: q.username });
        if (r.status === 200) reply = JSON.parse(r.body) as AskReply;
      } catch {
        reply = undefined;
      }
      if (reply?.done) {
        this.d.log?.(`w8936: ask_project ${q.id}: ${q.project.id} answered (${reply.text.length} characters)`);
        return finish(answerLine({ id: q.id, project: q.project.name, text: reply.text || '(an empty reply)' }));
      }
      if (this.now() >= q.until) {
        this.d.log?.(`w8936: ask_project ${q.id}: no answer from ${q.project.id} in time`);
        return finish(answerLine({ id: q.id, project: q.project.name, problem: `Its orchestrator did not finish a turn on it in ${Math.round(ASK_WAIT_MS / 60_000)} minutes${reply?.text ? `; what it had said so far: ${reply.text.slice(0, 600)}` : ''}. Answer your person with what you know, or ask again later.` }));
      }
      later(() => void step(), ASK_POLL_MS);
    };
    later(() => void step(), ASK_POLL_MS);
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
