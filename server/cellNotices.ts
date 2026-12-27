// w8913 S2c (docs/multi-project.md §4.5, §4.9, F8): a cell's notices and its "waiting on you" counts reach the hub.
// People subscribe their phones at the hub (one origin, one VAPID key), so a cell sends no push itself: it keeps what it
// would have sent in a short log, and the hub asks for it every few seconds (POST /internal/notices) and sends it to the
// phones of the people who hold a grant to that project, with the project's name and page. The tab bar's counts come
// the same way (POST /internal/badge). Everything a cell answers is checked here before the hub uses it: the hub trusts
// nothing a cell says (§4.2, F7).
import { randomUUID } from 'node:crypto';
import type { NotifyKind } from '../shared/types.ts';
import type { Notice } from './notify.ts';

/** The most notices a cell keeps for the hub, and the most one answer carries. */
export const NOTICE_LOG_MAX = 200;
export const NOTICES_PER_ANSWER = 50;
/** A notice older than this when the hub first sees it is not sent: a phone hears about now, not a backlog. */
export const NOTICE_MAX_AGE_MS = 10 * 60_000;
/** A cell's badge counts older than this are not shown (the cell stopped answering). */
export const BADGE_MAX_AGE_MS = 2 * 60_000;

const KINDS: ReadonlySet<NotifyKind> = new Set(['permission', 'person', 'turnEnd', 'error', 'standing', 'delegation', 'unity', 'host']);
const USER = /^[\w.@-]{1,64}$/;

export interface LoggedNotice {
  seq: number;
  /** When the cell fired it (ms). */
  at: number;
  notice: Notice;
  /** Who it is for, by login; absent: everyone with a grant to the project. */
  users?: string[];
}

/** What a cell answers POST /internal/notices with. */
export interface NoticesAnswer {
  /** This run of the cell: a new one means its log started again, so the hub's position in it is void. */
  boot: string;
  /** Where the hub stands after this answer. */
  seq: number;
  notices: LoggedNotice[];
  /** w11643: the cell's mark of what waits on people there (server/index.ts waitsNow); a new one: ask for its counts now. */
  waits?: string;
}

/** The cell's side: what it fired, for the hub to collect (Notifier.fired, in cell mode only). */
export class NoticeLog {
  readonly boot = randomUUID();
  private seq = 0;
  private readonly items: LoggedNotice[] = [];
  private readonly now: () => number;
  private readonly max: number;

  constructor(opts: { now?: () => number; max?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.max = opts.max ?? NOTICE_LOG_MAX;
  }

  add(notice: Notice, users?: string[]): void {
    this.items.push({ seq: ++this.seq, at: this.now(), notice, ...(users ? { users } : {}) });
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
  }

  /**
   * The answer to the hub's `{ boot, after }`. A hub that names no boot (it just started) learns where the log stands
   * and gets nothing, so a hub restart sends no phone the backlog; a hub that names another boot (this cell restarted)
   * gets the log from its start; else what came after `after`, at most NOTICES_PER_ANSWER at a time.
   */
  answer(body: unknown): NoticesAnswer {
    const b = (body && typeof body === 'object' ? body : {}) as { boot?: unknown; after?: unknown };
    if (typeof b.boot !== 'string') return { boot: this.boot, seq: this.seq, notices: [] };
    const after = b.boot === this.boot && Number.isSafeInteger(b.after) && (b.after as number) >= 0 ? (b.after as number) : 0;
    const notices = this.items.filter((i) => i.seq > after).slice(0, NOTICES_PER_ANSWER);
    return { boot: this.boot, seq: notices.length ? notices[notices.length - 1].seq : this.seq, notices };
  }
}

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : undefined);

/** One notice as a cell sent it, checked; undefined when it is not one. */
function checkNotice(v: unknown): Notice | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const n = v as Record<string, unknown>;
  if (!KINDS.has(n.kind as NotifyKind)) return undefined;
  const title = str(n.title, 120);
  const body = str(n.body, 300) ?? '';
  if (!title) return undefined;
  // Only an in-app route: the page's own hash (the service worker follows nothing else either, w5537).
  const url = typeof n.url === 'string' && /^#\/[\w\-/.~%?=&]{0,300}$/.test(n.url) ? n.url : '#/';
  const tag = (str(n.tag, 80) ?? '').replace(/[^\w:.-]/g, '') || 'cell';
  return { kind: n.kind as NotifyKind, title, body, url, tag };
}

/** A cell's answer to POST /internal/notices, checked (§4.2: nothing a cell says is trusted); a string says what is wrong. */
export function checkNoticesAnswer(v: unknown): NoticesAnswer | string {
  if (!v || typeof v !== 'object') return 'not an object';
  const a = v as Record<string, unknown>;
  if (typeof a.boot !== 'string' || !/^[\w-]{1,64}$/.test(a.boot)) return 'boot: an id';
  if (!Number.isSafeInteger(a.seq) || (a.seq as number) < 0) return 'seq: a whole number';
  if (!Array.isArray(a.notices) || a.notices.length > NOTICES_PER_ANSWER) return `notices: a list of at most ${NOTICES_PER_ANSWER}`;
  const notices: LoggedNotice[] = [];
  for (const i of a.notices as unknown[]) {
    if (!i || typeof i !== 'object') continue;
    const o = i as Record<string, unknown>;
    const notice = checkNotice(o.notice);
    if (!notice || !Number.isSafeInteger(o.seq) || !Number.isFinite(o.at)) continue;
    let users: string[] | undefined;
    if (o.users !== undefined) {
      if (!Array.isArray(o.users)) continue;
      users = (o.users as unknown[]).filter((u): u is string => typeof u === 'string' && USER.test(u)).slice(0, 100);
    }
    notices.push({ seq: o.seq as number, at: o.at as number, notice, ...(users ? { users } : {}) });
  }
  return { boot: a.boot, seq: a.seq as number, notices, ...(typeof a.waits === 'string' && /^\w{1,64}$/.test(a.waits) ? { waits: a.waits } : {}) };
}

/** A cell's answer to POST /internal/badge: per login, how many things wait on them there. A string says what is wrong. */
export function checkBadgeAnswer(v: unknown): Record<string, number> | string {
  if (!v || typeof v !== 'object') return 'not an object';
  const counts = (v as { counts?: unknown }).counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return 'counts: an object of login to a count';
  const out: Record<string, number> = {};
  let n = 0;
  for (const [u, c] of Object.entries(counts)) {
    if (++n > 500) break;
    if (USER.test(u) && Number.isSafeInteger(c) && (c as number) >= 0) out[u.toLowerCase()] = Math.min(c as number, 999);
  }
  return out;
}

/** A cell's notice as the hub sends it: the project's name first, its page to open, and a tag of its own. */
export function relayedNotice(id: string, name: string, n: Notice): Notice {
  return { ...n, title: `${name}: ${n.title}`.slice(0, 160), tag: `${id}:${n.tag}`, path: `/p/${id}/` };
}
