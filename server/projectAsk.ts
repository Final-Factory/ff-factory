// The hub's side of ask_project (w8936, shared/projectAsk.ts): send a person's orchestrator's question to the same
// person's own orchestrator in one of their project cells, then read the cell for the reply until that orchestrator's turn
// ends, and hand the reply back to the asker as a [project answer] line. The wait lives in this process: a portal restart
// drops it, and the asker is told nothing more (it may ask again). A question its cell does not take is kept on disk and
// tried again (w11553, server/keptSends.ts).

import crypto from 'node:crypto';
import { KEEP_MS, KEPT_MAX, KEPT_RETRY_MS, KeptSends, mayHaveArrived, whyNot, type Attempt, type Kept } from './keptSends.ts';
import { ASK_POLL_MS, ASK_WAIT_MS, answerLine, type AskReply } from '../shared/projectAsk.ts';

/** w11553: questions whose cell has not taken them yet. */
export const KEPT_ASKS_FILE = 'project-asks-kept.json';

interface AskSend {
  project: { id: string; name: string };
  username: string;
  displayName: string;
  askerSession: string;
  question: string;
}

export interface ProjectAskDeps {
  /** Where undelivered questions are kept across restarts. */
  dataDir?: string;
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
  private readonly kept: KeptSends<AskSend>;
  constructor(d: ProjectAskDeps) {
    this.d = d;
    this.kept = new KeptSends<AskSend>({
      dataDir: d.dataDir,
      file: KEPT_ASKS_FILE,
      attempt: (k) => this.retry(k),
      onSent: (k) => this.delivered(k.id, k.data),
      onGivenUp: (k) =>
        d.send(k.data.askerSession, answerLine({ id: k.id, project: k.data.project.name, projectId: k.data.project.id, problem: `It was NEVER delivered and is no longer kept: ${k.why}. The question was: ${k.data.question.slice(0, 600)}` })),
      now: d.now,
      later: d.later,
      log: d.log,
    });
  }

  /** Send the question; answers how it went, at once. The reply comes later through `send`. */
  async ask(a: { username: string; displayName: string; askerSession: string; project: string; question: string }): Promise<string> {
    const tabs = this.d.tabs(a.username);
    const p = tabs.find((t) => t.id === a.project.trim().toLowerCase());
    // The same answer for a project that does not exist and one the person does not hold (w8913: a login learns nothing of
    // a project it is not in).
    if (!p) return `refused: ${a.displayName} holds no project "${a.project.slice(0, 40)}". Theirs: ${tabs.map((t) => `${t.id} (${t.name})`).join(', ')}.`;
    // Only the project this hub serves itself, never by its id: Final Factory has a cell of its own now (w11553).
    if (p.builtIn) return `refused: ${p.name} is this project: answer from your own tools.`;
    if ((this.inFlight.get(a.askerSession) ?? 0) >= ASKS_IN_FLIGHT) return `refused: ${ASKS_IN_FLIGHT} questions of yours are still waiting for their answers; wait for one.`;
    const id = `q${crypto.randomBytes(5).toString('hex')}`;
    const data: AskSend = { project: { id: p.id, name: p.name }, username: a.username, displayName: a.displayName, askerSession: a.askerSession, question: a.question };
    const r = await this.sendToCell(id, data);
    if (r.status !== 200) {
      const why = whyNot(r, 'ask_project');
      if (!this.kept.hasRoom(a.askerSession)) return `not sent to ${p.name}: ${why}. Not kept either: ${KEPT_MAX} questions of yours already wait to be delivered.`;
      this.kept.keep({ id, sender: a.askerSession, since: this.now(), why, data });
      return `NOT delivered to ${p.name} yet: ${why}. The question is kept as ${id} and tried again every ${KEPT_RETRY_MS / 1000} seconds for ${KEEP_MS / 3_600_000} hours, across portal restarts: do not send it again. Its answer comes back as a [project answer ${id}] line once it is delivered and answered; if it never is, a line says so.`;
    }
    this.delivered(id, data);
    return `sent to ${a.displayName}'s own orchestrator in ${p.name} as question ${id}. Its answer comes back as a [project answer ${id}] line, usually within minutes; end your turn now unless you have more to do, and relay it when it comes.`;
  }

  private sendToCell(id: string, q: AskSend): Promise<{ status: number; body: string }> {
    return this.d.call(q.project.id, '/internal/ask', { id, person: q.username, question: q.question });
  }

  /** The cell has it: watch for the answer. */
  private delivered(id: string, q: AskSend): void {
    this.inFlight.set(q.askerSession, (this.inFlight.get(q.askerSession) ?? 0) + 1);
    this.d.log?.(`w8936: ask_project ${id}: ${q.username}'s orchestrator ${q.askerSession} asked ${q.project.id}`);
    this.poll({ id, project: q.project, username: q.username, askerSession: q.askerSession, until: this.now() + ASK_WAIT_MS });
  }

  /** Another try at a kept question (w11553). */
  private async retry(k: Kept<AskSend>): Promise<Attempt> {
    const q = k.data;
    if (!this.d.tabs(q.username).some((t) => t.id === q.project.id)) return { ok: false, final: true, why: `${q.displayName} no longer holds that project` };
    // An earlier try may have arrived with its answer lost: never deliver it twice.
    const seen = await this.d.call(q.project.id, '/internal/ask-answer', { id: k.id, person: q.username });
    if (mayHaveArrived(seen.status)) return { ok: false, why: whyNot(seen, 'ask_project') };
    if (seen.status === 200 && !(JSON.parse(seen.body) as AskReply).missing) return { ok: true };
    const r = await this.sendToCell(k.id, q);
    return r.status === 200 ? { ok: true } : { ok: false, why: whyNot(r, 'ask_project') };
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
        return finish(answerLine({ id: q.id, project: q.project.name, projectId: q.project.id, text: reply.text || '(an empty reply)' }));
      }
      if (this.now() >= q.until) {
        this.d.log?.(`w8936: ask_project ${q.id}: no answer from ${q.project.id} in time`);
        return finish(
          answerLine({
            id: q.id,
            project: q.project.name,
            projectId: q.project.id,
            problem: `Its orchestrator did not finish a turn on it in ${Math.round(ASK_WAIT_MS / 60_000)} minutes${reply?.text ? ' (partial text below)' : ''}. Answer your person with what you know, or ask again later.`,
            ...(reply?.text ? { partial: reply.text } : {}),
          }),
        );
      }
      later(() => void step(), ASK_POLL_MS);
    };
    later(() => void step(), ASK_POLL_MS);
  }
}
