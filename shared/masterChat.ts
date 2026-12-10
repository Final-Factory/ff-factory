// The All projects view's page-side rules (docs/master-view.md), kept free of the page so `node --test` loads them:
// how one project's read joins what the page already holds.
import type { ForMe, ForMeCard, ForMeLine } from './forMe.ts';

/** What the page holds of one project's reads (web/src/master.ts adds the tab's name and paths). */
export interface HeldProject {
  orchestrator: { id: string; status: string } | null;
  chat: ForMeLine[];
  cards: ForMeCard[];
  recent: string[];
  error?: string;
  loaded: boolean;
}

const sameJson = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * `q` with the read `r` joined in: new lines after the ones held (at most `keep`), the cards and titles as they are now.
 *
 * w8938: a read that changes nothing answers `q` itself, and a part that did not change keeps its own array, so the page
 * draws nothing for it. The view reads every project every few seconds; before this each read made a new project object,
 * and the whole chat (every line's Markdown) was drawn again for a poll that brought nothing.
 */
export function mergeRead<T extends HeldProject>(q: T, r: ForMe, keep: number): T {
  // A new orchestrator starts its seqs again: its chat replaces the last one's.
  const fresh = q.orchestrator?.id !== r.orchestrator?.id;
  const have = new Set(fresh ? [] : q.chat.map((l) => l.seq));
  const added = r.chat.filter((l) => !have.has(l.seq));
  const chat = fresh ? (q.chat.length || added.length ? added.slice(-keep) : q.chat) : added.length ? [...q.chat, ...added].slice(-keep) : q.chat;
  const orchestrator = q.orchestrator?.id === r.orchestrator?.id && q.orchestrator?.status === r.orchestrator?.status && !q.orchestrator === !r.orchestrator ? q.orchestrator : r.orchestrator;
  const cards = sameJson(q.cards, r.cards) ? q.cards : r.cards;
  const recent = sameJson(q.recent, r.recent) ? q.recent : r.recent;
  if (q.loaded && q.error === undefined && chat === q.chat && orchestrator === q.orchestrator && cards === q.cards && recent === q.recent) return q;
  return { ...q, orchestrator, chat, cards, recent, loaded: true, error: undefined };
}

/** `q` after a read that failed: the same object when it already says so. */
export function failedRead<T extends HeldProject>(q: T, error: string): T {
  return q.loaded && q.error === error ? q : { ...q, loaded: true, error };
}

// ---- a message on its way (w8938): shown the moment it is sent, until its project's chat shows it.

/** One project a message goes to. */
export interface PendingLeg {
  project: string;
  /** The orchestrator and the last line held of it when the message was sent: its line is a new one after that. */
  orchestrator: string | null;
  floor: number;
  /** The project took the message (its POST answered). */
  posted: boolean;
}

/** A message the person sent that its project's chat does not show yet. `legs` is empty while its project is worked out. */
export interface PendingSend {
  id: string;
  at: string;
  text: string;
  images: number;
  voice: boolean;
  /** The words it replies to. */
  quote?: string;
  legs: PendingLeg[];
}

/** A leg for `project` as its chat stands now. */
export const legFor = (project: string, held: HeldProject | undefined): PendingLeg => ({ project, orchestrator: held?.orchestrator?.id ?? null, floor: held?.chat.at(-1)?.seq ?? 0, posted: false });

/**
 * `pending` without the legs their projects' chats now show, and without the messages left with none.
 *
 * A leg is shown by the next line of the person's own in its project after the one held when it was sent; each line shows
 * one leg, oldest message first. (A line written from another device in the same second can stand in for it: the message
 * then leaves this list one read early, and its own line follows.) A new orchestrator starts its numbers again, so every
 * line of it counts as new. Nothing to drop answers `pending` itself.
 */
export function settle(pending: readonly PendingSend[], projectOf: (id: string) => HeldProject | undefined): readonly PendingSend[] {
  const claimed = new Map<string, Set<number>>();
  let changed = false;
  const next: PendingSend[] = [];
  for (const m of pending) {
    const legs = m.legs.filter((leg) => {
      const p = projectOf(leg.project);
      if (!p) return true;
      const floor = (p.orchestrator?.id ?? null) === leg.orchestrator ? leg.floor : 0;
      const taken = claimed.get(leg.project) ?? new Set<number>();
      claimed.set(leg.project, taken);
      const line = p.chat.find((l) => l.from === 'person' && l.seq > floor && !taken.has(l.seq));
      if (!line) return true;
      taken.add(line.seq);
      return false;
    });
    if (legs.length === m.legs.length) next.push(m);
    else {
      changed = true;
      if (legs.length) next.push({ ...m, legs });
    }
  }
  return changed ? next : pending;
}

/** Statuses in which an orchestrator is at work on its turn (a held permission is a card in Waiting, not work). */
const AT_WORK: Record<string, 'working' | 'starting'> = { running: 'working', starting: 'starting' };
export const atWork = (p: HeldProject): 'working' | 'starting' | undefined => (p.error ? undefined : AT_WORK[p.orchestrator?.status ?? '']);

/**
 * How long to wait before the next read of a project that is hot (its orchestrator is at work, or the person just wrote to
 * it): a second, or four times what its last read took when that is more, and never slower than the calm pace. A portal
 * that answers slowly is so asked less, not more.
 */
export const hotWait = (lastReadMs: number, calmMs: number, hotMs = 1000): number => Math.min(calmMs, Math.max(hotMs, Math.round(lastReadMs * 4)));

/**
 * How long until a project is read again. The quick pace is for a person who is there: `seen` is the page being visible,
 * `there` that they touched it lately (a view left open overnight is read at the calm pace, as before w8938), `busy` that
 * the project's orchestrator is at work or they just wrote to it.
 */
export function readPace(q: { seen: boolean; there: boolean; busy: boolean; lastReadMs: number }, calmMs: number, awayMs: number): number {
  if (!q.seen) return awayMs;
  return q.there && q.busy ? hotWait(q.lastReadMs, calmMs) : calmMs;
}

/**
 * w8938: does a page load come back to the All projects view this browser tab had open? Only a load that returns to where
 * the person was: a reload (theirs, or the page's own after a deploy), or Back and Forward into the page. A load that goes
 * somewhere (a link, a typed address, a bookmark, a notification that opens the page) shows its target: the view on top of
 * it would hide the very thing the person asked for. `kind` is the load's PerformanceNavigationTiming type; a browser that
 * does not say (undefined) keeps the view, as every load did before.
 */
export function opensAtLoad(stored: boolean, kind: string | undefined): boolean {
  if (!stored) return false;
  return kind === undefined || kind === 'reload' || kind === 'back_forward';
}
