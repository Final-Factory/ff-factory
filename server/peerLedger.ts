/**
 * w11534: the other half of a split ledger. Since H4 (w8946) the hub keeps the portal's requests and the Final Factory cell
 * keeps the project's, and requests on each side wait on requests of the other. The hub's first start after the cut-over
 * read every such wait as "wNNN is not in the ledger" and stalled it (w11514, w8990 and w7103 on 2026-12-25).
 *
 * Each side keeps one PeerLedger: what the other ledger last answered about the ids this side asks for. A lookup has three
 * outcomes, never two: the request, "it answered: no such request", or not read (it is down, was never asked, is an older
 * release, or its answer is over FRESH_MS old). Not read keeps every wait and is looked at again.
 *
 * The hub calls the cell (POST /internal/ledger, every few seconds), as every hub-to-cell exchange does; one call carries
 * both directions: what the caller asks and its answers to what the other side asked last. Nothing is kept on disk: after a
 * restart every id is not read until the first exchange.
 */
import { gatesOf } from '../shared/blockers.ts';
import { pairDidNotRun } from '../shared/capacity.ts';
import { asWorkPriority, WORK_BLOCKER_KINDS, type WorkBlocker, type WorkItem, type WorkRaise, type WorkStatus } from '../shared/types.ts';
import type { PeerWaiter } from './blockerRaises.ts';

/** An answer older than this is not relied on: the other ledger may have changed since. */
export const FRESH_MS = 2 * 60_000;
/** An id is asked again this long after its last answer. */
const AGAIN_MS = 10_000;
/** An id nobody looked up for this long is asked no more. */
const FORGET_MS = 15 * 60_000;
/** Bounds on one message, well under the hub's 64 KB on a cell's answer (cellProxy.ts CALL_BODY_MAX). */
const WANT_BYTES = 16 * 1024;
const ANSWER_BYTES = 32 * 1024;
const WANTS_MAX = 400;
const WAITS_MAX = 20;

const ID = /^w\d{1,9}$/;
const STATUSES: ReadonlySet<string> = new Set<WorkStatus>(['new', 'question', 'queued', 'blocked', 'active', 'stalled', 'merged', 'done', 'rejected', 'cancelled']);
const GATE_KINDS: ReadonlySet<string> = new Set(WORK_BLOCKER_KINDS);

/** What this side asks about one id: the request, and whether its worker delivered or reported since a time. */
interface Want {
  id: string;
  /** `<since ms>` and `<since ms>:<waiter id>`. */
  delivered?: string[];
  reported?: string[];
  /** w11773: the highest of the asking side's own requests that wait on it. Left out: none does, or an older release. */
  waiter?: Waiter;
}
type Waiter = Pick<PeerWaiter, 'priority' | 'by' | 'through'>;
type Gate = Pick<WorkBlocker, 'kind' | 'ref' | 'holder' | 'what' | 'at'>;
/** One answer: `none` says the ledger was read and has no such request. */
interface Answer {
  id: string;
  none?: true;
  title?: string;
  status?: WorkStatus;
  mergedInto?: string;
  outcome?: string;
  stalled?: string;
  timedFor?: string;
  didNotRun?: true;
  reopenedAt?: string;
  gates?: Gate[];
  delivered?: string[];
  reported?: string[];
}
export interface LedgerMessage {
  want: Want[];
  answers: Answer[];
}

/** This side's own ledger, for the other's questions. */
export interface OwnLedger {
  work: ReadonlyMap<string, WorkItem>;
  delivered: (w: WorkItem, since: number, waiter?: string) => boolean;
  reported: (w: WorkItem, since: number) => boolean;
  /** w11773: its highest waiter on each request it does not have, by its own stored priorities alone (blockerRaises.ts outsideWaiters). */
  waiters?: ReadonlyMap<string, WorkRaise>;
}

interface Entry {
  /** When this side last looked it up. */
  used: number;
  delivered: Set<string>;
  reported: Set<string>;
  /** The last answer and when it came. */
  at?: number;
  item?: WorkItem;
  isDelivered?: ReadonlySet<string>;
  isReported?: ReadonlySet<string>;
}

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const cut = (s: string | undefined, max: number) => (s && s.length > max ? `${s.slice(0, max - 1)}…` : s);
const strings = (v: unknown, ok: RegExp): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && ok.test(x)).slice(0, WAITS_MAX) : []);
const SINCE = /^\d{1,15}$/;
const DELIVERED = /^\d{1,15}:(?:w\d{1,9})?$/;
const deliveredKey = (since: number, waiter?: string) => `${Math.max(0, Math.trunc(since))}:${waiter?.toLowerCase() ?? ''}`;

export class PeerLedger {
  private readonly entries = new Map<string, Entry>();
  private readonly given = new WeakSet<WorkItem>();
  private theirs: Want[] = [];
  /** w11773: their waiter on each request here, by its id, and when they last said so. One message asks only the ids then due. */
  private readonly theirWaiters = new Map<string, Waiter & { at: number }>();
  private lastRead?: number;
  private lastFailure?: string;
  /** The other ledger's name, as people read it ("the Final Factory ledger"). */
  readonly name: string;
  private readonly now: () => number;

  constructor(name: string, now: () => number = Date.now) {
    this.name = name;
    this.now = now;
  }

  /** Looks `id` up, and so asks for it from the next exchange on. */
  private entry(id: string): Entry | undefined {
    const key = id.trim().toLowerCase();
    if (!ID.test(key)) return undefined;
    let e = this.entries.get(key);
    if (!e) this.entries.set(key, (e = { used: 0, delivered: new Set(), reported: new Set() }));
    e.used = this.now();
    return e;
  }

  private fresh(e: Entry | undefined): e is Entry & { at: number } {
    return e?.at !== undefined && this.now() - e.at <= FRESH_MS;
  }

  /** The request in the other ledger, as it last answered; undefined when it has none, or was not read (`unread` tells which). */
  get(id: string): WorkItem | undefined {
    const e = this.entry(id);
    return this.fresh(e) ? e.item : undefined;
  }

  /** Why the other ledger's answer about `id` is not known now; undefined when it answered (with the request, or that it has none). */
  unread(id: string): string | undefined {
    const e = this.entry(id);
    if (!e || this.fresh(e)) return undefined;
    if (this.lastFailure) return `${this.name} could not be read (${this.lastFailure})`;
    if (this.lastRead === undefined) return `${this.name} could not be read (it has not answered since this portal started)`;
    return `${this.name} could not be read (${e.at === undefined ? `it has not answered about ${id.trim().toLowerCase()} yet` : `its last answer about ${id.trim().toLowerCase()} is too old`})`;
  }

  /** Whether `w`, a request `get` gave, had what `waiter` waits for delivered after `since`. False until the other side says so. */
  delivered(w: WorkItem, since: number, waiter?: string): boolean {
    const e = this.entry(w.id);
    if (!e) return false;
    const key = deliveredKey(since, waiter);
    e.delivered.delete(key); // the latest asked last: only the last WAITS_MAX are sent
    e.delivered.add(key);
    return this.fresh(e) && !!e.isDelivered?.has(key);
  }

  reported(w: WorkItem, since: number): boolean {
    const e = this.entry(w.id);
    if (!e) return false;
    const key = String(Math.max(0, Math.trunc(since)));
    e.reported.delete(key);
    e.reported.add(key);
    return this.fresh(e) && !!e.isReported?.has(key);
  }

  /** Whether `w` is a request this side got from the other ledger. */
  has(w: WorkItem): boolean {
    return this.given.has(w);
  }

  /** w11773: what waits there on requests here, as the other side last said, none of it over FRESH_MS old. */
  waiters(): PeerWaiter[] {
    const now = this.now();
    return [...this.theirWaiters].filter(([, w]) => now - w.at <= FRESH_MS).map(([id, { at: _, ...w }]) => ({ id, ...w, ledger: this.name }));
  }

  /** The next message to the other side: what this side asks, oldest answer first, and the answers to its last questions. */
  message(own: OwnLedger): LedgerMessage {
    const now = this.now();
    for (const id of own.waiters?.keys() ?? []) this.entry(id); // a wait the blocker watch looks up no more (its request is stalled) still counts
    for (const [id, e] of this.entries) if (now - e.used > FORGET_MS) this.entries.delete(id);
    const want: Want[] = [];
    let size = 0;
    const due = [...this.entries].filter(([, e]) => e.at === undefined || now - e.at >= AGAIN_MS).sort(([, a], [, b]) => (a.at ?? 0) - (b.at ?? 0));
    for (const [id, e] of due) {
      const raise = own.waiters?.get(id);
      const waiter: Waiter | undefined = raise && { priority: raise.to, by: raise.by, ...(raise.through ? { through: raise.through } : {}) };
      const w: Want = { id, ...(waiter ? { waiter } : {}), ...(e.delivered.size ? { delivered: [...e.delivered].slice(-WAITS_MAX) } : {}), ...(e.reported.size ? { reported: [...e.reported].slice(-WAITS_MAX) } : {}) };
      size += JSON.stringify(w).length;
      if (size > WANT_BYTES || want.length >= WANTS_MAX) break;
      want.push(w);
    }
    const answers: Answer[] = [];
    size = 0;
    for (const w of this.theirs) {
      const a = answerOf(w, own);
      if (!a) continue;
      size += Buffer.byteLength(JSON.stringify(a));
      if (size > ANSWER_BYTES) break; // the rest stays not read there, and is asked again first
      answers.push(a);
    }
    return { want, answers };
  }

  /** The other side's message, checked: nothing it says is trusted beyond its own requests. Returns what is wrong, or undefined. */
  take(body: unknown): string | undefined {
    const b = body as { want?: unknown; answers?: unknown } | undefined;
    if (!b || typeof b !== 'object' || !Array.isArray(b.want) || !Array.isArray(b.answers)) {
      this.failed('a bad answer');
      return 'not a ledger message';
    }
    const now = this.now();
    this.theirs = b.want.slice(0, WANTS_MAX).flatMap((v: unknown) => {
      const w = (v ?? {}) as Record<string, unknown>;
      return typeof w.id === 'string' && ID.test(w.id) ? [{ id: w.id, delivered: strings(w.delivered, DELIVERED), reported: strings(w.reported, SINCE) }] : [];
    });
    for (const v of b.want.slice(0, WANTS_MAX)) {
      const w = (v ?? {}) as Record<string, unknown>;
      if (typeof w.id !== 'string' || !ID.test(w.id)) continue;
      const waiter = waiterOf(w.waiter);
      if (waiter) this.theirWaiters.set(w.id, { ...waiter, at: now });
      else this.theirWaiters.delete(w.id);
    }
    for (const [id, w] of this.theirWaiters) if (now - w.at > FRESH_MS) this.theirWaiters.delete(id);
    for (const v of b.answers.slice(0, WANTS_MAX)) {
      const a = (v ?? {}) as Record<string, unknown>;
      const e = typeof a.id === 'string' ? this.entries.get(a.id) : undefined;
      if (!e) continue; // never asked
      const item = a.none === true ? undefined : itemOf(a.id as string, a);
      if (a.none !== true && !item) continue; // unreadable: it stays as it was, and ages into not read
      e.at = now;
      e.item = item;
      if (item) this.given.add(item);
      e.isDelivered = new Set(strings(a.delivered, DELIVERED));
      e.isReported = new Set(strings(a.reported, SINCE));
    }
    this.lastRead = now;
    this.lastFailure = undefined;
    return undefined;
  }

  /** The exchange failed: what was answered before holds until it is FRESH_MS old. */
  failed(why: string): void {
    this.lastFailure = why;
  }
}

/** A store as these lookups need it: its own ledger, and the other half when the ledger is split. */
export interface SplitLedger {
  work: ReadonlyMap<string, WorkItem>;
  peer?: PeerLedger;
  /** w11590: whose number an id is, when this portal does not hand it out (server/requestNumbers.ts). */
  whose?: (id: string) => string | undefined;
}

/** A request by id: this ledger's, else the other's as it last answered. Only for reading: never change or store the result. */
export function findWork(s: SplitLedger, id: string): WorkItem | undefined {
  return s.work.get(id.trim().toLowerCase()) ?? s.peer?.get(id);
}

/** Why it is not known whether `id` exists: it is not in this ledger, and the other could not be read. Undefined when it is known. */
export function unreadWork(s: SplitLedger, id: string): string | undefined {
  return s.work.has(id.trim().toLowerCase()) ? undefined : s.peer?.unread(id);
}

/** What to tell someone who named `id`, which is not in this ledger: the other has it, could not be read, or has none either. */
export function missingWork(s: SplitLedger, id: string, none: string): string {
  const unread = unreadWork(s, id);
  const whose = s.work.has(id.trim().toLowerCase()) ? undefined : s.whose?.(id);
  if (unread) return `${id} is not in this ledger, and ${unread}: whether it exists is not known; ask again in a minute${whose ? `. ${whose}` : ''}`;
  const t = s.peer?.get(id);
  return t ? `${t.id} is a request of ${s.peer!.name}, not of this one (${t.status}${t.mergedInto ? ` into ${t.mergedInto}` : ''} there): read or change it there` : whose ? `${none}. ${whose}` : none;
}

function waiterOf(v: unknown): Waiter | undefined {
  const w = (v ?? {}) as Record<string, unknown>;
  const priority = asWorkPriority(w.priority);
  if (!priority || typeof w.by !== 'string' || !ID.test(w.by)) return undefined;
  return { priority, by: w.by, ...(typeof w.through === 'string' && ID.test(w.through) ? { through: w.through } : {}) };
}

function answerOf(q: Want, own: OwnLedger): Answer | undefined {
  const w = own.work.get(q.id);
  // An empty ledger is one not loaded or lost, never proof that a request does not exist.
  if (!w) return own.work.size ? { id: q.id, none: true } : undefined;
  const gates = gatesOf(w).map((g): Gate => ({ kind: g.kind, ...(g.ref ? { ref: g.ref } : {}), ...(g.holder ? { holder: g.holder } : {}), what: cut(g.what, 200)!, at: g.at }));
  const delivered = (q.delivered ?? []).filter((k) => {
    const [since, waiter] = k.split(':');
    return own.delivered(w, Number(since), waiter || undefined);
  });
  const reported = (q.reported ?? []).filter((k) => own.reported(w, Number(k)));
  return {
    id: q.id,
    title: cut(w.title, 200),
    status: w.status,
    ...(w.mergedInto ? { mergedInto: w.mergedInto } : {}),
    ...(w.outcome ? { outcome: cut(w.outcome, 700) } : {}),
    ...(w.stalled ? { stalled: cut(w.stalled.reason, 300) } : {}),
    ...(w.timedLeg?.for ? { timedFor: w.timedLeg.for } : {}),
    ...(pairDidNotRun(w) ? { didNotRun: true as const } : {}),
    ...(w.reopenedAt ? { reopenedAt: w.reopenedAt } : {}),
    ...(gates.length ? { gates } : {}),
    ...(delivered.length ? { delivered } : {}),
    ...(reported.length ? { reported } : {}),
  };
}

/** The request an answer describes: only what a wait on it is judged by. It has no workers here, and is never stored. */
function itemOf(id: string, a: Record<string, unknown>): WorkItem | undefined {
  if (typeof a.status !== 'string' || !STATUSES.has(a.status)) return undefined;
  const gates = (Array.isArray(a.gates) ? a.gates : []).slice(0, 10).flatMap((v: unknown): WorkBlocker[] => {
    const g = (v ?? {}) as Record<string, unknown>;
    if (typeof g.kind !== 'string' || !GATE_KINDS.has(g.kind)) return [];
    const ref = text(g.ref, 200);
    const holder = text(g.holder, 200);
    return [{ kind: g.kind as WorkBlocker['kind'], ...(ref ? { ref } : {}), ...(holder ? { holder } : {}), what: text(g.what, 200) ?? '', at: text(g.at, 40) ?? '', by: 'the other ledger' }];
  });
  const merged = text(a.mergedInto, 12)?.toLowerCase();
  const outcome = text(a.outcome, 700);
  const stalled = text(a.stalled, 300);
  const timedFor = text(a.timedFor, 12);
  const reopenedAt = text(a.reopenedAt, 40);
  return {
    id,
    title: text(a.title, 200) ?? '',
    brief: '',
    priority: 'normal',
    keys: [],
    requestedBy: { userId: '', displayName: '' },
    requesters: [],
    humanAsked: false,
    status: a.status as WorkStatus,
    createdAt: '',
    updatedAt: '',
    sessionIds: [],
    overlaps: [],
    asks: 0,
    log: [],
    ...(merged && ID.test(merged) ? { mergedInto: merged } : {}),
    ...(outcome ? { outcome } : {}),
    ...(stalled !== undefined ? { stalled: { at: '', kind: 'blocked', reason: stalled } } : {}),
    ...(timedFor ? { timedLeg: { for: timedFor, forSession: '', from: '', small: [] } } : {}),
    ...(a.didNotRun === true ? { pair: { didNotRun: true } } : {}),
    ...(reopenedAt ? { reopenedAt } : {}),
    ...(gates.length ? { blocked: gates[0] } : {}),
    ...(gates.length > 1 ? { alsoBlocked: gates.slice(1) } : {}),
  } as unknown as WorkItem;
}
