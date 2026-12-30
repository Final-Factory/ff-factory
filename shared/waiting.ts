// The requests that wait on a person (w1228), for the Dispatcher page's "Waiting on input" tab: what each one is, what is
// asked, whose move it is, how long it has waited, and FF Factory's read of it. A pure function over the ledger and the
// live states (shared/workState.ts), so the sidebar, the phone's bell and the tab all count the same items.
import { FLAG_LABEL, questionFor, WORK_OPEN, type OpenAsk, type SessionInfo, type WorkItem } from './types.ts';
import { asksWhatItAsks } from './waitSummary.ts';
import { handUpCardOf, handUpPerson, type WorkLive } from './workState.ts';
import { onRequest } from './blockers.ts';
import { cardParts, type CardPart } from './questionCard.ts';
import { cardHeld, standingCard } from './cardReview.ts';

const OPEN = new Set<string>(WORK_OPEN);

/** What is asked: approve or decline an intake request, answer a question, or check something (a worker's permission or report). */
export type WaitingAsk = 'approve' | 'answer' | 'check';

export interface WaitingItem {
  w: WorkItem;
  live: WorkLive;
  ask: WaitingAsk;
  /** It is the viewer's move (a reviewer's approval, their own question, a design question for them, a person named as them). */
  mine: boolean;
  /** Who it waits on, in words ("a reviewer", "Ben"). */
  on: string[];
  /** When it began to wait (ISO); the request's last change when nothing says better. */
  since: string;
  /** What is asked, in one plain sentence. */
  text: string;
  /** FF Factory's recommendation, only where its own triage gives one. */
  recommendation?: string;
}

export interface WaitingViewer {
  userId: string;
  displayName: string;
  /** Whether the viewer is one of the intake's reviewers (IntakeSummary.reviewerIds). */
  reviewer: boolean;
}

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The request kinds whose triage is a reason to approve. A needs-human request gets no recommendation: it is the person's call. */
const APPROVE_CLASS: Partial<Record<NonNullable<WorkItem['triage']>['class'], string>> = {
  'obvious-bug': 'an obvious bug',
  person: 'asked by a person',
  regression: 'a nightly regression',
  'ffbox-desync': 'an FFBox desync PR',
  'ffbox-crash': 'an FFBox crash or hang diagnosis',
};

/** FF Factory's recommendation for a pending intake request: a possible repeat first, else its triage class; nothing when it is the person's call. */
export function intakeRecommendation(w: WorkItem): string | undefined {
  const repeat = w.overlaps[0];
  if (repeat) return `Check first: it may repeat ${repeat.ref} “${clip(repeat.title, 60)}” (${repeat.why}).`;
  const cls = w.triage?.class;
  if (cls && APPROVE_CLASS[cls]) return `Approve (${APPROVE_CLASS[cls]}): ${w.triage!.reason}`;
  return undefined;
}

/**
 * The open question a request keeps while its live state shows something else (w11569): its worker went on, a gate came
 * after it, or another worker waits. It stays before its person until they answer.
 */
function keptCard(w: WorkItem, live: WorkLive) {
  const r = standingCard(w);
  if (!r || live.handUpCard) return undefined;
  return live.state !== 'waiting' || live.outside || (live.worker && r.worker && live.worker !== r.worker) ? r : undefined;
}

export function describe(w: WorkItem, live: WorkLive): { ask: WaitingAsk; text: string; since: string; recommendation?: string } {
  if (w.approval?.state === 'pending') {
    return {
      ask: 'approve',
      text: w.gameReview?.merge ? `Its pull request ${w.gameReview.merge.ref} changes the game and does not merge until it is approved (${w.approval.why}).` : `Nothing is worked on this ${w.source ? 'report' : 'request'} until it is approved${w.approval.why ? ` (not approved automatically: ${w.approval.why})` : ''}.`,
      since: w.createdAt,
      recommendation: intakeRecommendation(w),
    };
  }
  if (w.question) return { ask: 'answer', text: `${w.question.by ? `${w.question.by} handed this question to ${questionFor(w).map((r) => r.displayName).join(', ')}` : 'The dispatcher asks'}: ${w.question.text}`, since: w.question.at };
  if (w.flag) return { ask: 'answer', text: `${FLAG_LABEL[w.flag.kind]}: ${w.flag.text}`, since: w.flag.at };
  const kept = keptCard(w, live);
  if (kept) return { ask: 'answer', text: kept.question, since: kept.at };
  return { ask: 'check', text: live.why, since: w.updatedAt };
}

/** Whose move it is, for a request in the live state "waiting". */
export function isMyMove(w: WorkItem, live: WorkLive, ask: WaitingAsk, me: WaitingViewer): boolean {
  if (ask === 'approve') return me.reviewer;
  if (w.question) return questionFor(w).some((r) => same(r.userId, me.userId));
  if (w.flag) return w.flag.for.some((r) => same(r.userId, me.userId));
  const on = (keptCard(w, live)?.who ?? live.waitsOn ?? []).map((n) => n.toLowerCase());
  if (on.length) return on.includes(me.displayName.toLowerCase());
  return w.requesters.some((r) => same(r.userId, me.userId));
}

/**
 * Every open request whose live state is "waiting" (Waiting on input), the viewer's own moves first, then the rest;
 * within each part the one that has waited longest first.
 */
export function waitingItems(work: readonly WorkItem[], live: ReadonlyMap<string, WorkLive>, me: WaitingViewer): WaitingItem[] {
  const out: WaitingItem[] = [];
  for (const w of work) {
    const l = live.get(w.id);
    // A decision is listed whatever the request is doing meanwhile (w1356): a worker mid-turn on it makes its live state Working,
    // which workLive checks first, but the sidebar's Needs you counts the question, and its click has to find it here.
    // w11569: one its project's orchestrator still checks is before nobody yet.
    if (!l || cardHeld(w) || (l.state !== 'waiting' && !isDecision(w))) continue;
    const d = describe(w, l);
    out.push({ w, live: l, ...d, mine: isMyMove(w, l, d.ask, me), on: keptCard(w, l)?.who ?? l.waitsOn ?? [] });
  }
  return out.sort((a, b) => Number(b.mine) - Number(a.mine) || a.since.localeCompare(b.since));
}

/** A request's place on the tab with no viewer (list_work, the [needs you] message): what is asked, on whom, since when. */
export function waitingItemOf(w: WorkItem, live: WorkLive): Omit<WaitingItem, 'mine'> {
  const d = describe(w, live);
  return { w, live, ...d, on: d.ask === 'approve' ? ['a reviewer'] : (keptCard(w, live)?.who ?? live.waitsOn ?? []) };
}

/** An open ask_person question of the viewer's own orchestrator, as a card of its own (w1868). */
export interface AskItem {
  /** The orchestrator chat it was asked in: a click answers it there. */
  sessionId: string;
  a: OpenAsk;
  /** The request it is about, when it names one the ledger holds, open or not (w6813). */
  w?: WorkItem;
  /** The request it names is stalled or closed: the question still waits until it is answered or closed (w6813). */
  closedRequest?: boolean;
}

/**
 * The viewer's orchestrator's open questions (SessionInfo.openAsks), each its own card on the tab (w1868, lothsahn: "make
 * sure that all pending questions that you have show up on the intake portal so that I can click through them quickly"),
 * oldest first. Left out only: one its request's own card on this tab already asks (the same question in its [needs you]):
 * one question, one card.
 *
 * w6813 (lothsahn, 2026-11-28: "I don't have cards for those six. Please investigate and figure out why those cards were
 * missing in the dispatch window"): every question the store holds open shows. Six were left out: four named a request that
 * was stalled or closed meanwhile (w5710 and w5691 stalled, w6780 and w6704 done; #1287's keep-or-revert question still
 * mattered after its request closed), so a card about a request that is not open now shows, marked so. And a question its
 * request's [needs you] asks was left out even when that request's card was not on the tab (its worker went on to another
 * wait, so its live state left Waiting on input): `onTab` names the requests whose cards the tab shows, and only those hide one.
 */
export function orchestratorAsks(
  sessions: readonly Pick<SessionInfo, 'id' | 'kind' | 'orchestratorRole' | 'requestedBy' | 'openAsks'>[],
  work: readonly WorkItem[],
  me: Pick<WaitingViewer, 'userId'>,
  onTab?: ReadonlySet<string>,
): AskItem[] {
  const out: AskItem[] = [];
  for (const s of sessions) {
    if (s.kind !== 'orchestrator' || s.orchestratorRole !== 'personal' || !same(s.requestedBy?.userId, me.userId)) continue;
    for (const a of s.openAsks ?? []) {
      const w = a.request ? work.find((x) => x.id === a.request) : undefined;
      const open = !!w && OPEN.has(w.status);
      if (w && open && (!onTab || onTab.has(w.id)) && askedByItsCard(a, w)) continue;
      out.push({ sessionId: s.id, a, ...(w ? { w } : {}), ...(w && !open ? { closedRequest: true } : {}) });
    }
  }
  return out.sort((x, y) => x.a.at.localeCompare(y.a.at));
}

/** Whether request `w`'s own card asks what open question `a` asks: its unanswered [needs you] holds the same question (w1812). */
export function askedByItsCard(a: Pick<OpenAsk, 'ask'>, w: Pick<WorkItem, 'needsYou'>): boolean {
  const r = w.needsYou && !w.needsYou.answered && !w.needsYou.held ? w.needsYou : undefined;
  return !!r && asksWhatItAsks(a.ask, r);
}

/** The one count the Waiting tab, its badge, its tooltip and the Requests banner share (w6436). */
export interface WaitingTotals {
  /** Everything waiting on a person: the queue plus the orchestrator's cards that no queued request already holds. */
  total: number;
  /** Of those, the viewer's move. Always <= total. */
  onMe: number;
  /** total - onMe, never negative. */
  onOthers: number;
}

/**
 * Counts the queue and the cards as one set (w6436). A card about a request already in the queue is that request, counted once
 * (and it is on the viewer, since their orchestrator asks them); any other card is one more item, on the viewer.
 */
export function waitingTotals(queue: readonly WaitingItem[], asks: readonly AskItem[]): WaitingTotals {
  const byId = new Map<string, boolean>(queue.map((i) => [i.w.id, i.mine]));
  let extra = 0;
  for (const a of asks) {
    if (a.w && byId.has(a.w.id)) byId.set(a.w.id, true);
    else extra++;
  }
  const onMe = [...byId.values()].filter(Boolean).length + extra;
  const total = byId.size + extra;
  return { total, onMe, onOthers: total - onMe };
}

/** How stale a wait is: past a day it is "old", past three days "stale". */
export function waitAge(since: string, now: number): 'fresh' | 'old' | 'stale' {
  const age = now - Date.parse(since);
  return age > 3 * 86_400_000 ? 'stale' : age > 86_400_000 ? 'old' : 'fresh';
}

/** An approval, a question or a design question: something a person decides, whatever else the request is doing. */
export const isDecision = (w: WorkItem) => w.approval?.state === 'pending' || !!w.question || !!w.flag || handUpCardOf(w) || !!standingCard(w);

export interface Decision {
  w: WorkItem;
  /** Approve or decline it, or answer it. */
  ask: 'approve' | 'answer';
  /** When it began to wait (ISO). */
  at: string;
  /** What is asked, in a line for the sidebar's Needs you list. */
  text: string;
}

/**
 * The decisions that wait on the viewer and need no live state to find: an intake approval (a reviewer's), the dispatcher's
 * question to them, a design question for them, oldest first. The sidebar's "Needs you" list (one item each, w1356) and the
 * phone's bell count these (cheap field reads on every state push). The tab shows every one as a card with its buttons
 * (waitingItems lists them whatever the request is doing), so a click on an item finds its card; it adds the waits only a
 * live state shows (a worker's declared wait, its report).
 */
export function decisionsOn(work: readonly WorkItem[], me: WaitingViewer): Decision[] {
  const out: Decision[] = [];
  for (const w of work) {
    if (cardHeld(w)) continue;
    const kept = standingCard(w);
    if (w.approval?.state === 'pending') {
      if (me.reviewer) out.push({ w, ask: 'approve', at: w.createdAt, text: `Approve or decline ${w.id}` });
    } else if (w.question) {
      if (questionFor(w).some((r) => same(r.userId, me.userId))) out.push({ w, ask: 'answer', at: w.question.at, text: `Answer ${w.id}: ${clip(w.question.text, 90)}` });
    } else if (w.flag) {
      if (w.flag.for.some((r) => same(r.userId, me.userId))) out.push({ w, ask: 'answer', at: w.flag.at, text: `Answer ${w.id}: ${clip(w.flag.text, 90)}` });
    }
    // w5577: a hand-up left unfiled 12 h is its person's card: file or drop the follow-ups.
    else if (handUpCardOf(w) && (w.handedUp?.to ?? []).some((u) => same(u, me.userId))) out.push({ w, ask: 'answer', at: w.handedUp!.card!, text: `File or drop ${w.id}'s handed-up follow-ups` });
    // w11569: a question stays before its person until they answer it, whatever its request does meanwhile.
    else if (kept?.to.some((u) => same(u, me.userId))) out.push({ w, ask: 'answer', at: kept.at, text: `Answer ${w.id}: ${clip(kept.question, 90)}` });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** How many decisions wait on the viewer, and since when. */
export function decisionsOnMe(work: readonly WorkItem[], me: WaitingViewer): { count: number; since: string } {
  const d = decisionsOn(work, me);
  return { count: d.length, since: d[0]?.at ?? '' };
}

/** The live facts of a worker session that say it stands still on a person (w2856). */
export type HoldingSession = Pick<SessionInfo, 'id' | 'kind' | 'status' | 'pendingPermissions' | 'waitingOn'>;

/**
 * Whether answering a request's wait lets a worker go on (w2856, lothsahn: "have it have the question at the top so it's easy
 * to answer"): a worker of it waits for an OK on a tool, or declared it waits on a person (waiting_on_person, or the
 * unanswered [needs you] of a worker that still exists). A stopped or errored worker holds nothing; the dispatcher's own
 * question or an intake approval holds no worker either.
 */
export function holdsWorker(w: Pick<WorkItem, 'sessionIds' | 'needsYou' | 'links'> & Partial<Pick<WorkItem, 'movedOff'>> | undefined, sessions: readonly HoldingSession[]): boolean {
  if (!w) return false;
  // w6309 (the w6331 review): a worker moved off it that a merge listed again is held by none of its waits (onRequest).
  const mine = sessions.filter((s) => s.kind === 'worker' && onRequest(w, s.id) && s.status !== 'stopped' && s.status !== 'error');
  if (mine.some((s) => s.pendingPermissions?.length || s.waitingOn)) return true;
  const r = w.needsYou;
  return !!r && !r.answered && !!r.worker && r.kind !== 'question' && mine.some((s) => s.id === r.worker);
}

/**
 * The order of the tab's cards (w2856): the questions that hold up a worker first, then the rest; oldest first within each.
 * Stable for equal times.
 */
export function waitOrder<T extends { at: string; holds: boolean }>(cards: readonly T[]): T[] {
  return [...cards].sort((x, y) => Number(y.holds) - Number(x.holds) || x.at.localeCompare(y.at));
}

/**
 * w4238 (lothsahn: "Alter ff portal so that I can click answers for Ben's questions"): the owners a request's waiting
 * question waits on, when the viewer, another owner, may answer it for them with one click; undefined when not. The click
 * sends the same answer message to the viewer's own orchestrator as their own question's click does, and its update_work
 * note takes w3606's owner path (server/orchestrators.ts ownerActsForOwner), which is the gate that counts: this mirrors it so
 * the buttons show only where that path answers. Only between owners: the viewer is one, the request's people are all
 * owners, and whoever its question waits on is an owner other than the viewer. Left out on purpose: an intake approval
 * (the reviewers' own, w1597), a wait with no open question (a worker's permission prompt or a report: nothing a note
 * answers), an orchestrator's ask_person question (its person's own chat, answered there only), and any wait that also
 * names a non-owner.
 */
export function ownerAnswersFor(
  w: WorkItem,
  live: Pick<WorkLive, 'waitsOn'> | undefined,
  me: { userId: string; role?: string } | undefined,
  owners: readonly { userId: string; displayName: string }[] | undefined,
): string[] | undefined {
  if (!me || me.role !== 'owner' || !owners?.length || !OPEN.has(w.status)) return undefined;
  const isOwner = (id: string | undefined) => owners.some((o) => same(o.userId, id));
  const ownerNamed = (n: string) => owners.some((o) => same(o.displayName, n) || same(o.userId, n));
  if (!isOwner(me.userId) || w.approval?.state === 'pending') return undefined;
  if (!w.requesters.length || !w.requesters.every((r) => isOwner(r.userId)) || !isOwner(w.requestedBy.userId)) return undefined;
  const handUp = handUpCardOf(w);
  const open = !!w.question || !!w.flag || (!!w.needsYou && !w.needsYou.answered) || handUp;
  if (!open || cardHeld(w)) return undefined;
  // The server's gate reads questionFor; a design question's own people must be owners too (w3606: never a non-owner's).
  // w11855: a handed-up follow-up card (w5577) waits on handUpPerson(w); another owner may file or drop it for them.
  const asked = (
    handUp && !w.question && !w.flag && !(w.needsYou && !w.needsYou.answered)
      ? [handUpPerson(w)]
      : [...questionFor(w), ...(w.flag?.for ?? [])]
  ).filter((r, i, all) => all.findIndex((x) => same(x.userId, r.userId)) === i);
  if (!asked.length || !asked.every((r) => isOwner(r.userId)) || asked.some((r) => same(r.userId, me.userId))) return undefined;
  const on = live?.waitsOn ?? [];
  if (on.some((n) => !ownerNamed(n))) return undefined;
  const meName = owners.find((o) => same(o.userId, me.userId))?.displayName;
  if (on.some((n) => same(n, meName) || same(n, me.userId))) return undefined;
  // w9032: grouped by this name (WaitingTab), so one spelling per owner: a requester a standing agent recorded as "ben" is Ben.
  return asked.map((r) => owners.find((o) => same(o.userId, r.userId))?.displayName ?? r.displayName);
}

/**
 * One thing that waits on the viewer, as the "Waiting on you" list shows it (w6825, layout B of r228): an agent's permission
 * prompt, a standing agent's request for a worker, a request in the ledger whose move is the viewer's, or an open question of
 * the viewer's own orchestrator. `at` is when it began to wait; `holds` that answering it lets an agent or a worker go on.
 */
export type OnYouItem =
  | { kind: 'permission'; key: string; at: string; holds: true; sessionId: string; requestId: string }
  | { kind: 'delegation'; key: string; at: string; holds: true; delegationId: string }
  | { kind: 'wait'; key: string; at: string; holds: boolean; item: WaitingItem; part?: CardPart }
  | { kind: 'ask'; key: string; at: string; holds: boolean; item: AskItem };

export interface OnYouInput {
  sessions: readonly Pick<SessionInfo, 'id' | 'kind' | 'status' | 'orchestratorRole' | 'requestedBy' | 'openAsks' | 'pendingPermissions' | 'waitingOn'>[];
  delegations?: readonly { id: string; status: string; createdAt: string }[];
  /** The open requests. */
  work: readonly WorkItem[];
  /** Every request the page has, closed ones too: an orchestrator's question about a request closed since still names it. */
  allWork?: readonly WorkItem[];
  live: ReadonlyMap<string, WorkLive>;
  me: WaitingViewer & { role?: string };
  /** The viewer's own orchestrator (AppState.orchestratorId). */
  orchestratorId?: string;
}

export interface OnYou {
  /** What waits on the viewer, in the one order every place shows it. Its length is THE count. */
  items: OnYouItem[];
  /** Every request in Waiting on input (the Dispatcher tab's queue, whoever's move it is). */
  queue: WaitingItem[];
  /** The queue's requests that wait on someone else (the tab's other sections, the panel's "N more wait on someone else"). */
  others: WaitingItem[];
}

/**
 * The one list and order of what waits on the viewer (w6825, ben: "the intake more front and center in the experience"): the
 * orchestrator page's right panel, the Dispatcher's Waiting on input tab ("Waiting on you"), the sidebar's Needs you block,
 * the phone's bell and the browser title all show this list, its count and its order. The order: permission prompts first
 * (an agent stands still on each), then what holds an agent or a worker (a standing agent's request, a question its worker
 * waits on), then the rest; oldest first within each (waitOrder).
 *
 * What is in it: every permission prompt the viewer answers (their own orchestrator's and workers'; another person's
 * orchestrator never, the dispatcher's only for an owner), every pending delegation, the queue's requests whose move is the
 * viewer's (waitingItems' mine), and their orchestrator's open questions (orchestratorAsks; one its request's card in the
 * queue asks is that request, counted once and on the viewer, w6436 and w6813). A request whose only wait is a worker's
 * permission prompt already on top is not listed again.
 */
/**
 * w6825: a request's receipt (an answer given on this page), if it answered the wait the request shows now. A wait that
 * began after the answer (the same request asks something new) is a new question: its card shows its buttons, not "Sent".
 */
export function receiptFor<R extends { at: number }>(answered: Readonly<Record<string, R>>, cardId: string, since: string): R | undefined {
  const r = answered[cardId];
  if (!r) return undefined;
  const began = Date.parse(since);
  return Number.isFinite(began) && began > r.at ? undefined : r;
}

export function onYou(input: OnYouInput): OnYou {
  const { sessions, work, live, me } = input;
  const items: OnYouItem[] = [];
  const prompted = new Set<string>();
  for (const s of sessions) {
    if (!s.pendingPermissions?.length) continue;
    if (s.kind === 'orchestrator' && s.id !== input.orchestratorId && (s.orchestratorRole === 'personal' || me.role !== 'owner')) continue;
    prompted.add(s.id);
    for (const p of s.pendingPermissions) items.push({ kind: 'permission', key: `p:${p.requestId}`, at: p.createdAt, holds: true, sessionId: s.id, requestId: p.requestId });
  }
  for (const d of input.delegations ?? []) if (d.status === 'pending') items.push({ kind: 'delegation', key: `d:${d.id}`, at: d.createdAt, holds: true, delegationId: d.id });
  const queue = waitingItems(work, live, me);
  const asks = orchestratorAsks(sessions, input.allWork ?? work, me, new Set(queue.map((i) => i.w.id)));
  // An ask hidden because its request's card asks it makes that request the viewer's (waitingTotals).
  const askedOf = new Set<string>();
  const queued = new Map(queue.map((i) => [i.w.id, i.w]));
  for (const s of sessions) {
    if (s.kind !== 'orchestrator' || s.orchestratorRole !== 'personal' || !same(s.requestedBy?.userId, me.userId)) continue;
    for (const a of s.openAsks ?? []) {
      const w = a.request ? queued.get(a.request) : undefined;
      if (w && askedByItsCard(a, w)) askedOf.add(w.id);
    }
  }
  // w9032 (w8954, w8638): a hand-up's card and the viewer's orchestrator's open question about that same request are one
  // wait: the question shows (it carries the orchestrator's words), the raw "N follow-up requests handed up" card does not.
  // Answering or closing the question closes the card too (Orchestrators.handUpCardAnswered).
  const askedAbout = new Set(asks.flatMap((a) => (a.w && !a.closedRequest ? [a.w.id] : [])));
  const foldedHandUp = (i: WaitingItem) => !!i.live.handUpCard && askedAbout.has(i.w.id) && !i.w.question && !i.w.flag && !(i.w.needsYou && !i.w.needsYou.answered);
  // w11569: a card the review found to ask what the orchestrator's open question asks: that question shows, for as long as it
  // is open. Closed without an answer, this card is on the tab again.
  const foldedCard = (i: WaitingItem) => {
    const r = i.w.needsYou;
    const f = r && !r.answered && !i.w.needsYouMore?.length ? r.foldedInto : undefined;
    return !!f && asks.some((a) => a.sessionId === f.sessionId && a.a.seq === f.seq);
  };
  const mine = queue.filter((i) => (i.mine || askedOf.has(i.w.id)) && !foldedHandUp(i) && !foldedCard(i));
  const others = queue.filter((i) => !(i.mine || askedOf.has(i.w.id)));
  // w11141: a request's workers by id, not every session for every card (part of 1 to 2 s portal blocks, 2026-12-24).
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const onIt = (w: Pick<WorkItem, 'sessionIds'> | undefined) => (w?.sessionIds ?? []).flatMap((id) => { const s = byId.get(id); return s ? [s] : []; });
  const cards: Exclude<OnYouItem, { kind: 'permission' } | { kind: 'delegation' }>[] = [];
  for (const i of mine) {
    const workers = onIt(i.w).filter((s) => s.kind === 'worker' && onRequest(i.w, s.id));
    // Its worker's permission prompt is on top already: one wait, one row.
    if (i.ask === 'check' && workers.some((s) => prompted.has(s.id)) && !(i.w.needsYou && !i.w.needsYou.answered)) continue;
    // A request its card asks the viewer's orchestrator's question about (w6813) counts as theirs, but keeps its own `mine`:
    // its card answers as the Waiting on input tab always did (for its owner, or not at all).
    // w6925: a wait of several questions is a card per question, each counted, each with its own buttons.
    const parts = i.ask === 'approve' ? [] : cardParts(i.w);
    if (parts.length) for (const part of parts) cards.push({ kind: 'wait', key: `w:${i.w.id}:q${part.index + 1}`, at: i.since, holds: holdsWorker(i.w, onIt(i.w)), item: i, part });
    else cards.push({ kind: 'wait', key: `w:${i.w.id}`, at: i.since, holds: holdsWorker(i.w, onIt(i.w)), item: i });
  }
  for (const a of asks) cards.push({ kind: 'ask', key: `a:${a.sessionId}:${a.a.seq}`, at: a.a.at, holds: holdsWorker(a.w, onIt(a.w)), item: a });
  const perms = items.filter((i) => i.kind === 'permission').sort((x, y) => x.at.localeCompare(y.at));
  const dels = items.filter((i) => i.kind === 'delegation').sort((x, y) => x.at.localeCompare(y.at));
  return { items: [...perms, ...dels, ...waitOrder(cards)], queue, others };
}

/**
 * w9032: the tab bar with the shown project's badge set to `waiting`, the count its own page works out from the live state
 * (onYou, the list /api/projects counts too), so the badge moves when cards close rather than at the next minute's poll.
 * `base` is the page's base path ('' for the hub's own project, "/p/<id>" for another). Undefined: nothing to change.
 */
export function tabsWithWaiting<T extends { path: string; waiting?: number }>(tabs: readonly T[] | undefined, base: string, waiting: number): T[] | undefined {
  const path = base ? `${base}/` : '/';
  const t = tabs?.find((x) => x.path === path);
  if (!tabs || !t || (t.waiting ?? 0) === waiting) return undefined;
  return tabs.map((x) => (x === t ? { ...x, waiting } : x));
}

/**
 * w11643: what the All projects tab counts: every project's own count and, on a hub that is no project itself, the portal's
 * own (`portal`; undefined elsewhere, where the hub's project holds it). `title` says where they wait, so the number can be
 * traced to its cards. A project that has not said its count is named, never taken for 0 in silence.
 */
export function allWaiting(tabs: readonly { name: string; waiting?: number }[] | undefined, portal?: number): { n: number; title: string } {
  const parts: { name: string; waiting?: number }[] = [...(portal === undefined ? [] : [{ name: 'All projects chat', waiting: portal }]), ...(tabs ?? [])];
  const n = parts.reduce((sum, p) => sum + (p.waiting ?? 0), 0);
  const where = parts.filter((p) => p.waiting).map((p) => `${p.name} ${p.waiting}`).join(', ');
  const unknown = parts.filter((p) => p.waiting === undefined).map((p) => p.name).join(', ');
  return { n, title: `${n} waiting on you${where ? `: ${where}` : ''}${unknown ? ` (not counted, no answer lately: ${unknown})` : ''}` };
}

/**
 * w11643: a string that changes when a card, a question or a permission prompt opens, closes or changes hands, from field
 * reads alone. It is asked every few seconds, where the counts themselves (every request's live state) are too dear; a
 * change of it is when they are worked out again. A wait only the live state shows is found by the slower polls.
 */
export function waitMark(input: Pick<OnYouInput, 'sessions' | 'delegations'> & { work: Iterable<WorkItem> }): string {
  const out: string[] = [];
  for (const s of input.sessions) {
    if (s.pendingPermissions?.length) out.push(`p:${s.pendingPermissions.map((p) => p.requestId).join()}`);
    if (s.openAsks?.length) out.push(`a:${s.id}:${s.openAsks.map((a) => a.seq).join()}`);
    if (s.waitingOn) out.push(`s:${s.id}:${JSON.stringify(s.waitingOn)}`);
  }
  for (const d of input.delegations ?? []) if (d.status === 'pending') out.push(`d:${d.id}`);
  for (const w of input.work) {
    if (!OPEN.has(w.status)) continue;
    const r = w.needsYou;
    const card = [
      w.approval?.state === 'pending' ? 'approve' : '',
      w.question ? `${w.question.at}>${questionFor(w).map((p) => p.userId).join()}` : '',
      w.flag ? `${w.flag.at}>${w.flag.for.map((p) => p.userId).join()}` : '',
      r && !r.answered ? `${r.key}@${r.at}${r.held ? ' held' : ''}>${r.to.join()}` : '',
      handUpCardOf(w) ? `${w.handedUp?.card}>${(w.handedUp?.to ?? []).join()}` : '',
    ];
    if (card.some(Boolean)) out.push(`w:${w.id}:${card.join('|')}`);
  }
  return out.join('\n');
}
