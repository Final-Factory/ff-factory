/**
 * What one portal said of its work here, and what waits for that portal (w11567, step 3a): kept per project, so that one daemon can
 * serve several portals without the last welcome replacing what the others said. A daemon has one portal today.
 *
 * Read across projects, a question fails closed: what one portal has not said yet is not known, and a worker one portal lists is no
 * stranger and not removed, whatever another says.
 */
import { projectNow, type ProjectRun } from '../server/projectRun.ts';
import type { SandboxPoolSettings } from '../shared/types.ts';
import type { ToDaemon } from '../server/machineProtocol.ts';
import type { SessionOwner } from '../server/resumable.ts';
import { Delivery } from './delivery.ts';
import { PortalCalls, type PortalLink } from './portalCalls.ts';
import type { BenchPriority } from '../shared/types.ts';
import { sharedBench, type BenchSent } from './sharedBench.ts';

type Welcome = Extract<ToDaemon, { type: 'welcome' }>;
type Resumable = Extract<ToDaemon, { type: 'resumable' }>;

/** A portal's check-ins by session; one whose time cannot be read is not kept. */
export function wakesOf(w: Record<string, string>): Map<string, number> {
  return new Map(Object.entries(w).map(([id, at]) => [id, Date.parse(at)] as [string, number]).filter(([, t]) => Number.isFinite(t)));
}

export class PortalFacts {
  /** Its welcome came since this daemon started: until then who is live or waited for is not known (w1196). */
  welcomed = false;
  /** The sessions its last welcome listed for this machine: a process of one of them is this machine's. */
  sessions = new Set<string>();
  /** w11545: workers some of whose requests are in another portal (the welcome's `partKnown`): what they left is not this portal's to judge. */
  partKnown = new Set<string>();
  /** The workers it sent a message to since that welcome, which may not list them. */
  readonly sentTo = new Set<string>();
  /** w11545: agents running here that its last welcome did not name. They run on, and nothing of theirs is judged finished. */
  readonly strangers = new Set<string>();
  /** w11545: sessions it had removed here: their hosts are this daemon's to end (hostWatch), known or not. */
  readonly removed = new Set<string>();
  /**
   * Sessions here that a request still waits for, as it last said (welcome, `resumable`; server/resumable.ts, w1097):
   * their temp folders stay while they are stopped. A portal from before w1097 sends none, and the sweep works as before.
   */
  resumable = new Set<string>();
  /** The check-ins set there, by session. */
  wakes = new Map<string, number>();
  /** Every session here with a request not closed, and its requests (w1379); undefined: it never said. */
  owners?: Record<string, SessionOwner>;
  /** w9027: when it last sent owners (cleanup facts' ownersAt). */
  ownersAt?: string;
  /** w11174: sessions that may start again though no request or check-in names them; undefined: this portal does not say. */
  mayReturn?: Set<string>;
  /** w11194: closed workers that said DONE themselves, told that their temp folder is erased then (server/saidDone.ts); empty: it names none. */
  saidDone = new Set<string>();
  /** w10073: priority ranks of its open Queued FFU requests that can run here. */
  ffuQueued: number[] = [];
  /** w11175: the timed runs whose results it holds; undefined: a portal that does not say. */
  timedSent?: ReadonlySet<string>;
  /** Its agent cap (welcome.maxSessions, w536): its sandboxes' and standing agents mid-turn together. */
  maxSessions = 3;
  /** w10894: its agent limit as it means it (welcome.agentLimit); undefined from an older portal. */
  agentLimit?: number;
  /** The limit on light folders while they are retired here. */
  lightLimit?: number;
  /** The pool settings it last sent. */
  poolSettings?: SandboxPoolSettings | null;

  /** w1628: its workers' priorities and what it says of the computer, as its last bench_priorities had them; undefined: none came yet. */
  bench?: { sessions: Record<string, BenchPriority>; sent: BenchSent };

  /** What is not sent to it yet. */
  outbox: string[] = [];
  /** w11647: which transcript lines it has on its disk. */
  readonly delivery: Delivery;
  /** Tool calls to it; the ones that set a request's wait are held across an outage (w2422). */
  readonly calls: PortalCalls;

  readonly scope: () => string;
  /** Its login, fence and Claude Code folder: what it asks for is done as this project's work. */
  readonly project: ProjectRun;

  constructor(scope: () => string, link: PortalLink & { mark: (n: number) => void }, project = projectNow()) {
    this.scope = scope;
    this.project = project;
    this.delivery = new Delivery(link.mark);
    this.calls = new PortalCalls(link);
  }

  /** The lists a welcome and a `resumable` both carry. */
  private takeLists(msg: Welcome | Resumable): void {
    this.lightLimit = msg.lightLimit;
    if (msg.wakes) this.wakes = wakesOf(msg.wakes);
    this.mayReturn = msg.mayReturn && new Set(msg.mayReturn);
    this.saidDone = new Set(msg.saidDone);
    if (msg.owners) {
      this.owners = msg.owners;
      this.ownersAt = new Date().toISOString();
    }
    this.ffuQueued = msg.ffuQueued ?? [];
  }

  takeResumable(msg: Resumable): void {
    this.resumable = new Set(msg.sessionIds);
    this.takeLists(msg);
  }

  /**
   * `here`: the workers of this daemon that no other portal has; `runs`: which of them run now; `mayRemove`: whose removal is this
   * portal's to ask. Answers who is a stranger only since this welcome, and who is dropped: neither listed nor left running.
   *
   * w11545: one it does not name that still runs may belong to a project's own portal by now: not this portal's to stop, so it runs
   * on, and where it works stays taken (lingeringHosts), until a person ends it.
   */
  takeWelcome(msg: Welcome, o: { here: string[]; runs: (id: string) => boolean; mayRemove: (id: string) => boolean }): { strange: string[]; dropped: string[] } {
    this.delivery.welcomed(msg.marks === true);
    this.timedSent = msg.timedSent && new Set(msg.timedSent);
    // The machine's agent cap (w536; a portal before it sent the old main-clone max_agents here).
    this.maxSessions = msg.maxSessions;
    this.agentLimit = msg.agentLimit;
    if (msg.resumable) this.resumable = new Set(msg.resumable);
    this.takeLists(msg);
    this.sessions = new Set(msg.sessions.map((s) => s.id));
    this.sentTo.clear();
    this.partKnown = new Set(msg.partKnown);
    // w11563: restored since, so it is no longer this portal's to end once it moves to another
    for (const id of [...this.sessions, ...this.partKnown]) this.removed.delete(id);
    // its `remove` may have found this computer offline: stopped with the dropped ones
    for (const id of msg.removed ?? []) if (!this.sessions.has(id) && o.mayRemove(id)) this.removed.add(id);
    const were = new Set(this.strangers);
    this.strangers.clear();
    const unlisted = o.here.filter((id) => !this.sessions.has(id));
    for (const id of unlisted) if (!this.removed.has(id) && o.runs(id)) this.strangers.add(id);
    this.welcomed = true;
    return { strange: [...this.strangers].filter((id) => !were.has(id)), dropped: unlisted.filter((id) => !this.strangers.has(id)) };
  }
}

/** Every portal of this daemon. What reads across them is here; `only` is for what has not been told apart by project yet. */
export class Portals {
  private readonly all: PortalFacts[];

  constructor(first: PortalFacts) {
    this.all = [first];
  }

  /**
   * Refused until the switch itself is built (step 4) and start-up work and timers name their project: with a second portal before
   * that, one project's work could still take another's login. `untilReady` is for the tests of this file.
   */
  add(p: PortalFacts, untilReady?: 'test'): void {
    if (untilReady !== 'test') throw new Error(`a second portal (${p.scope()}) cannot join this daemon yet: not all of its work names its project (w11567)`);
    if (this.all.some((x) => x.scope() === p.scope())) throw new Error(`this daemon has a portal of ${p.scope()} already (w11567)`);
    this.all.push(p);
  }

  /** The one portal. With a second, whoever asks this must be told which one it means: it fails rather than pick one. */
  get only(): PortalFacts {
    if (this.all.length !== 1) throw new Error('this daemon has several portals, and this step names none of them (w11567)');
    return this.all[0];
  }

  /** Whether a scope is another portal's here than `p`. */
  another(p: PortalFacts, scope: string | undefined): boolean {
    return this.all.some((x) => x !== p && x.scope() === scope);
  }

  /**
   * Why worker `id` is not `p`'s to start. An id is eight characters that each portal draws by itself, and everything here goes by it
   * (the host's folder, the temp folder, the notes, the slots), so one id is one worker on a computer: the first project to have it
   * keeps it. `label`: whose its host here is. A host whose project says the worker is gone was moved to `p`'s portal, and one that a
   * portal calls `partKnown` is the same worker in both: neither is a clash.
   */
  idTaken(p: PortalFacts, id: string, label: string | undefined): string | undefined {
    for (const x of this.all) {
      if (x === p || x.partKnown.has(id) || p.partKnown.has(id)) continue;
      if (x.sessions.has(id) || x.sentTo.has(id)) return `worker id ${id} is taken on this computer by a worker of ${x.scope()}: start this work as a new worker`;
      if (label === x.scope() && !x.welcomed) return `whose worker ${id} is on this computer is not known yet; send again`;
    }
    return undefined;
  }

  // With one portal each of these is that portal's own set, not a copy: the daemon adds to some.
  private join<T>(of: (p: PortalFacts) => Set<T>, but?: (x: T) => boolean): Set<T> {
    if (this.all.length === 1) return of(this.all[0]);
    const all = new Set(this.all.flatMap((p) => [...of(p)]));
    if (but) for (const x of all) if (but(x)) all.delete(x);
    return all;
  }
  private readonly listed = (id: string) => this.all.some((p) => p.sessions.has(id));

  get welcomed(): boolean {
    return this.all.every((p) => p.welcomed);
  }
  get sessions(): Set<string> {
    return this.join((p) => p.sessions);
  }
  get partKnown(): Set<string> {
    return this.join((p) => p.partKnown);
  }
  get strangers(): Set<string> {
    return this.join((p) => p.strangers, this.listed);
  }
  get removed(): Set<string> {
    return this.join((p) => p.removed, this.listed);
  }
  get resumable(): Set<string> {
    return this.join((p) => p.resumable);
  }
  /** Of a worker two portals have a check-in for, the earlier. */
  get wakes(): Map<string, number> {
    if (this.all.length === 1) return this.all[0].wakes;
    const all = new Map<string, number>();
    for (const p of this.all) for (const [id, at] of p.wakes) all.set(id, Math.min(at, all.get(id) ?? Infinity));
    return all;
  }
  get owners(): Record<string, SessionOwner> | undefined {
    if (this.all.length === 1) return this.all[0].owners;
    return this.all.every((p) => p.owners) ? Object.assign({}, ...this.all.map((p) => p.owners)) : undefined;
  }
  /** The oldest: what is judged by it is as old as that. */
  get ownersAt(): string | undefined {
    const at = this.all.map((p) => p.ownersAt);
    return at.every((x) => x !== undefined) ? at.sort()[0] : undefined;
  }
  get mayReturn(): Set<string> | undefined {
    return this.all.every((p) => p.mayReturn) ? this.join((p) => p.mayReturn!) : undefined;
  }
  /** Not one that another portal still has something for. */
  get saidDone(): Set<string> {
    return this.join((p) => p.saidDone, (id) => this.all.some((p) => !p.saidDone.has(id) && (p.sessions.has(id) || p.partKnown.has(id))));
  }
  get ffuQueued(): number[] {
    return this.all.length === 1 ? this.all[0].ffuQueued : this.all.flatMap((p) => p.ffuQueued);
  }
  /** What they said together, as two daemons on one root have it (machine/sharedBench.ts): the first portal is the main one. */
  get bench(): PortalFacts['bench'] {
    const said = this.all.flatMap((p) => p.bench ?? []);
    return said.length < 2 ? said[0] : said.map((b) => ({ ...b, placed: {} })).reduce(sharedBench);
  }
  get timedSent(): ReadonlySet<string> | undefined {
    if (this.all.length === 1) return this.all[0].timedSent;
    return this.all.every((p) => p.timedSent) ? new Set(this.all.flatMap((p) => [...p.timedSent!])) : undefined;
  }
}
