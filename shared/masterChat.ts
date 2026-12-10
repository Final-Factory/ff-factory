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
