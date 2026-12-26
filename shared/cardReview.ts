// Every question card is reviewed first (w11569, lothsahn, 2026-12-26: "Let's have a review step where you review every card
// that comes to you ... Have your review trigger before any cards are presented to me, ben, or anyone else"). Each project's
// own orchestrator reviews its project's cards. The pure parts the server and the page share; the review itself is
// server/cardReview.ts, what only a person may decide is server/cardGates.ts; docs/orchestrators.md, "Every card is reviewed first".
import type { WorkCardReview, WorkItem, WorkNeedsYou } from './types.ts';
import { questionShareKey } from './workState.ts';

export type CardReviewMode = 'off' | 'log' | 'on';
/** What a project with no `cardReview` setting does, a new one included. */
export const CARD_REVIEW_DEFAULT: CardReviewMode = 'log';
export const cardReviewMode = (v: unknown): CardReviewMode => (v === 'off' || v === 'log' || v === 'on' ? v : CARD_REVIEW_DEFAULT);

/**
 * How long a card waits for its review before its person sees it, marked "not reviewed". Measured on 157 turns of one busy
 * orchestrator (2026-12-26): half took under 26 s, nine in ten under 211 s, the longest 731 s. So ten minutes covers nearly
 * every turn it may be in the middle of plus the review's own, and four covers nine in ten for an urgent request.
 */
export const CARD_REVIEW_MS = 10 * 60_000;
export const CARD_REVIEW_URGENT_MS = 4 * 60_000;
/** Cards raised within this of each other go to the reviewer in one message. */
export const CARD_REVIEW_GATHER_MS = 5_000;
/** How often a worker's cards on one request may be sent back in a day; after that they are passed on or answered. */
export const CARD_REVIEW_ROUNDS = 2;
export const CARD_REVIEW_ROUNDS_MS = 24 * 3_600_000;
/** Finished reviews kept on a request. */
export const CARD_REVIEWS_KEPT = 20;
/** How long "Answered for you" lists an answer. */
export const ANSWERED_FOR_YOU_MS = 7 * 86_400_000;
/** How long a declaration made mid-turn reads as "being checked" before its card exists (the turn's end makes it). */
export const CARD_PENDING_MS = 60_000;

export const flagKey = (f: { at: string }) => `flag:${f.at}`;
export const approvalKey = (w: Pick<WorkItem, 'createdAt'>) => `approval:${w.createdAt}`;
export const questionKey = (q: { at: string }) => `question:${q.at}`;

type Carded = Pick<WorkItem, 'needsYou' | 'cardReview' | 'question' | 'flag' | 'approval' | 'createdAt'>;

/** The review that holds a card of `w` back from its people now, if one does. */
export const holding = (w: Pick<WorkItem, 'cardReview'>): WorkCardReview | undefined => (w.cardReview?.state === 'held' && w.cardReview.mode === 'on' ? w.cardReview : undefined);

/** Every card on a request: the one shown and those that wait behind it, answered or not. */
export const allCards = (w: Pick<WorkItem, 'needsYou' | 'needsYouMore'>): WorkNeedsYou[] => [...(w.needsYou ? [w.needsYou] : []), ...(w.needsYouMore ?? [])];
/** Those nobody answered yet, the one shown first. */
export const openCards = (w: Pick<WorkItem, 'needsYou' | 'needsYouMore'>): WorkNeedsYou[] => allCards(w).filter((r) => !r.answered);
/** Whether two cards ask one question of one worker (w1812): the same wait, or the same one said on another request. */
export const sameWait = (a: WorkNeedsYou, b: WorkNeedsYou): boolean => a.key === b.key || (a.worker === b.worker && questionShareKey(a.key) !== undefined && questionShareKey(a.key) === questionShareKey(b.key));
/**
 * The copies of `w`'s card `r` on other requests, shown there or waiting in line. A copy of a card that a newer one replaced
 * goes with the card `w` shows. `all`: those already answered too.
 */
export function copiesOf(items: Iterable<WorkItem>, w: WorkItem, r: WorkNeedsYou, all = false): { x: WorkItem; c: WorkNeedsYou }[] {
  const own = allCards(w);
  return [...items].filter((x) => x !== w).flatMap((x) =>
    (all ? allCards(x) : openCards(x))
      .filter((c) => c.sharedWith === w.id && (sameWait(c, r) || (!c.answered && r === w.needsYou && !own.some((o) => sameWait(o, c)))))
      .map((c) => ({ x, c })),
  );
}

const needsHeld = (w: Pick<WorkItem, 'needsYou'>) => !!w.needsYou?.held && !w.needsYou.answered;

/** Whether the request's intake approval is still being checked. */
export const approvalHeld = (w: Carded) => w.approval?.state === 'pending' && holding(w)?.key === approvalKey(w);
/** Whether the dispatcher's question on it is. */
export const questionHeld = (w: Carded) => !!w.question && needsHeld(w) && w.needsYou!.key === questionKey(w.question);
/** Whether its design question or escalated error is. */
export const flagHeld = (w: Carded) => !!w.flag && (holding(w)?.key === flagKey(w.flag) || (w.flag.kind === 'error' && needsHeld(w) && w.needsYou!.key.startsWith('error:')));

/**
 * Whether the card a request shows is one its orchestrator is still checking: no person is shown it, counted it or
 * notified of it. The card is the one the Waiting tab would show (shared/waiting.ts describe's order).
 */
export function cardHeld(w: Carded): boolean {
  if (w.approval?.state === 'pending') return approvalHeld(w);
  if (w.question) return questionHeld(w);
  if (w.flag) return flagHeld(w);
  return needsHeld(w);
}

/**
 * The open card that stays until its person answers (WorkNeedsYou.standing), whatever its request or worker does meanwhile.
 * One shared with another request is that request's card.
 */
export const standingCard = (w: Pick<WorkItem, 'needsYou'>): WorkNeedsYou | undefined =>
  w.needsYou?.standing && !w.needsYou.answered && !w.needsYou.sharedWith && !w.needsYou.held ? w.needsYou : undefined;

/** Why the card a request shows came to its person without the review, for the card to say; undefined when it was reviewed. */
export function notReviewedWhy(w: Carded): string | undefined {
  if (w.needsYou && !w.needsYou.answered) return w.needsYou.notReviewed;
  const r = w.cardReview;
  const key = w.approval?.state === 'pending' ? approvalKey(w) : w.flag ? flagKey(w.flag) : undefined;
  return r?.mode === 'on' && r.state === 'timed-out' && r.key === key ? r.reason : undefined;
}

export interface AnsweredForYou {
  w: Pick<WorkItem, 'id' | 'title'>;
  r: WorkCardReview;
  /** Whether undo still reopens the question. */
  undo: boolean;
}

/** What orchestrators answered or closed for this person in the last week, newest first: their "Answered for you" list. */
export function answeredForYou(work: readonly WorkItem[], me: { userId: string }, now: number): AnsweredForYou[] {
  const mine = (u: string) => u.toLowerCase() === me.userId.toLowerCase();
  const out: AnsweredForYou[] = [];
  for (const w of work) {
    for (const r of w.cardReviews ?? []) {
      if (r.mode !== 'on' || (r.state !== 'answered' && r.state !== 'moot' && r.state !== 'undone')) continue;
      if (now - (Date.parse(r.doneAt ?? r.at) || 0) > ANSWERED_FOR_YOU_MS) continue;
      if (!r.to.some((p) => mine(p.userId)) && !mine(r.reviewer.userId)) continue;
      out.push({ w: { id: w.id, title: w.title }, r, undo: r.state !== 'undone' && !!r.card && w.status !== 'done' && w.status !== 'cancelled' });
    }
  }
  return out.sort((a, b) => (b.r.doneAt ?? b.r.at).localeCompare(a.r.doneAt ?? a.r.at));
}
