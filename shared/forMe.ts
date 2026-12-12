// The master view (w8925, docs/master-view.md §4): what one project holds for the signed-in person, read by the page's
// "All projects" view from every project it holds (`GET /api/for-me`, under each project's own base, through the hub's
// proxy for a cell). Only that person's own things: their orchestrator's chat with them and what waits on them (onYou, the
// list their own Waiting tab shows). Pure functions over the transcript and the onYou list, so `node --test` loads them.
import { splitForYou } from './forYou.ts';
import { parseNotice } from './notices.ts';
import { isTrivialReply, quietSeqs } from './quietTurns.ts';
import type { ImageRef, OpenAsk, Requester, TranscriptEvent, WorkItem } from './types.ts';
import type { CardPart } from './questionCard.ts';
import type { OnYouItem, WaitingAsk } from './waiting.ts';
import { handUpCardOf } from './workState.ts';

/** One line of the person's chat with their orchestrator, as the master view shows it. */
export interface ForMeLine {
  /** Its seq in the orchestrator's transcript: a reply to it there names it (`replyTo`). */
  seq: number;
  at: string;
  /** The person's own message, the orchestrator's message to them, or a harness line that needs them. */
  from: 'person' | 'orchestrator' | 'notice';
  text: string;
  /** The orchestrator marked it [for you]. */
  forYou?: true;
  /**
   * w8983: its text was cut at LINE_MAX; this is the whole text's length. The page says so and offers the whole text
   * (GET /api/for-me/line?seq=, wholeLine).
   */
  full?: number;
  /**
   * The pictures it carries (w8938), kept with the transcript: the ones the person sent with their message, or the copies of
   * the files an orchestrator's message shows (each with the `path` the message names), which outlive the folder they were
   * in. Read from the project's own /api/uploads/<its orchestrator's session>/<id>.
   */
  images?: ImageRef[];
}

/** The fields of a request a card needs (the title, the question, its answers' records), and nothing of its log. */
export type ForMeWork = Pick<WorkItem, 'id' | 'title' | 'status' | 'priority' | 'question' | 'flag' | 'needsYou' | 'requestedBy' | 'handedUp'> & { brief: string };

/** One thing that waits on the person in this project (an OnYouItem the page can draw without the project's state). */
export type ForMeCard =
  | { kind: 'permission'; key: string; at: string; holds: true; sessionId: string; requestId: string }
  | { kind: 'delegation'; key: string; at: string; holds: true; delegationId: string }
  | { kind: 'wait'; key: string; at: string; holds: boolean; ask: WaitingAsk; mine: boolean; on: string[]; text: string; recommendation?: string; w: ForMeWork; part?: CardPart; handUp?: true }
  | { kind: 'ask'; key: string; at: string; holds: boolean; sessionId: string; a: OpenAsk; w?: ForMeWork; closedRequest?: boolean };

/** What `GET /api/for-me` answers. */
export interface ForMe {
  /** This project's id (the hub's for Final Factory). */
  project: string;
  /** The person's own orchestrator here, if they have one yet (a read makes none). */
  orchestrator: { id: string; status: string } | null;
  /** Their chat lines after `after`, oldest first, at most CHAT_MAX. */
  chat: ForMeLine[];
  /** What waits on them here, in onYou's order. */
  cards: ForMeCard[];
  /** The titles of their newest open requests here, for the router (docs/master-view.md §3). */
  recent: string[];
  /**
   * w9012: the workers' permission prompts answered lately here that were the person's to see (their own workers', or
   * answered by them), newest last, so an answered notice says whether it was allowed or denied. Kept in the server's
   * memory only (ANSWERS_KEPT, ANSWER_KEEP_MS): after a restart an answered notice says only that it no longer waits.
   */
  answered?: ForMeAnswer[];
  /**
   * w9012: the standing agents' delegation requests decided here lately (ANSWER_KEEP_MS, at most ANSWERS_KEPT), newest last,
   * so a delegation notice says whether it was approved or rejected. From the delegations themselves: kept across restarts.
   */
  decided?: ForMeDecided[];
}

/** One delegation request decided (w9012). */
export interface ForMeDecided {
  delegationId: string;
  approved: boolean;
  /** Approved by its agent's auto-approve rules, not a person. */
  auto?: boolean;
  /** Who approved it, unless it was the person who reads it. */
  by?: string;
}

/** One permission prompt of a worker, answered by a person (w9012). */
export interface ForMeAnswer {
  sessionId: string;
  requestId: string;
  /** When the prompt was made (its card's `at`), matched to a notice the way its card is (shared/masterChat.ts noticeLink). */
  at: string;
  allow: boolean;
  /** Who answered, unless it was the person who reads it. */
  by?: string;
}

/** How many answers one project keeps, and for how long (w9012). */
export const ANSWERS_KEPT = 200;
export const ANSWER_KEEP_MS = 3 * 24 * 60 * 60_000;

/** At most this many chat lines per answer; the page asks again from the last one's seq. */
export const CHAT_MAX = 50;
/** A line's text is cut here: the project's own chat has the rest. */
export const LINE_MAX = 8000;
/** The transcript's tail the chat lines are read from (a poll reads no more than this). */
export const CHAT_TAIL = 600;
/** How many request titles the router gets per project. */
export const RECENT_MAX = 5;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A chat line's text, cut at LINE_MAX, with the whole length when it was (w8983). */
const lineText = (s: string) => (s.length > LINE_MAX ? { text: clip(s, LINE_MAX), full: s.length } : { text: s });
const pictures = (e: { images?: ImageRef[] }) => (e.images?.length ? { images: e.images } : {});

/**
 * The person-visible chat in `events` (a tail of their orchestrator's transcript) after seq `after`: their own messages,
 * the orchestrator's messages that say something (quiet chat's rule, shared/quietTurns.ts, whatever their own setting),
 * and the harness lines that need them. Tool calls, results and routine turns are left out; questions with buttons come as
 * cards (openAsks), not lines.
 */
export function chatLines(events: readonly TranscriptEvent[], after: number, max = CHAT_MAX): ForMeLine[] {
  const hidden = quietSeqs(events);
  const out: ForMeLine[] = [];
  for (const e of events) {
    if (e.seq <= after || hidden.has(e.seq)) continue;
    if (e.kind === 'user') {
      if (e.from === 'human') out.push({ seq: e.seq, at: e.t, from: 'person', ...lineText(e.text), ...pictures(e) });
      else if (parseNotice(e.text).attention) out.push({ seq: e.seq, at: e.t, from: 'notice', ...lineText(e.text) });
    } else if (e.kind === 'assistant' && !isTrivialReply(e.text)) {
      const fy = splitForYou(e.text);
      out.push({ seq: e.seq, at: e.t, from: 'orchestrator', ...lineText(fy.text), ...(fy.forYou ? { forYou: true as const } : {}), ...pictures(e) });
    }
  }
  return out.slice(-max);
}

/**
 * w8983: the whole text of the chat line at `seq` in `events`, as chatLines draws it but not cut, for "Show the whole
 * message" under a line cut at LINE_MAX. Undefined for a seq that is no chat line.
 */
export function wholeLine(events: readonly TranscriptEvent[], seq: number): string | undefined {
  // A line the chat would draw (not a quiet turn, a tool call or a routine harness line), read as chatLines reads it.
  if (!chatLines(events, seq - 1, Infinity).some((l) => l.seq === seq)) return undefined;
  const e = events.find((x) => x.seq === seq)!;
  return e.kind === 'assistant' ? splitForYou(e.text).text : e.kind === 'user' ? e.text : undefined;
}

/** A request as a card carries it. */
export function slimWork(w: WorkItem): ForMeWork {
  return {
    id: w.id,
    title: w.title,
    status: w.status,
    priority: w.priority,
    brief: clip(w.brief ?? '', 1200),
    requestedBy: w.requestedBy as Requester,
    ...(w.question ? { question: w.question } : {}),
    ...(w.flag ? { flag: w.flag } : {}),
    ...(w.needsYou ? { needsYou: w.needsYou } : {}),
    // w9022: a hand-up card lists its follow-ups whole in the All projects view too.
    ...(w.handedUp ? { handedUp: w.handedUp } : {}),
  };
}

/** The onYou list as cards. */
export function cardsOf(items: readonly OnYouItem[]): ForMeCard[] {
  return items.map((it): ForMeCard => {
    switch (it.kind) {
      case 'permission':
      case 'delegation':
        return it;
      case 'wait': {
        const i = it.item;
        return {
          kind: 'wait',
          key: it.key,
          at: it.at,
          holds: it.holds,
          ask: i.ask,
          mine: i.mine,
          on: i.on,
          text: i.text,
          ...(i.recommendation ? { recommendation: i.recommendation } : {}),
          w: slimWork(i.w),
          ...(it.part ? { part: it.part } : {}),
          ...(handUpCardOf(i.w) ? { handUp: true as const } : {}),
        };
      }
      case 'ask': {
        const i = it.item;
        return { kind: 'ask', key: it.key, at: it.at, holds: it.holds, sessionId: i.sessionId, a: i.a, ...(i.w ? { w: slimWork(i.w) } : {}), ...(i.closedRequest ? { closedRequest: true } : {}) };
      }
    }
  });
}

/** The titles of the person's newest open requests (`open`: the project's open requests). */
export function recentTitles(open: readonly WorkItem[], userId: string, max = RECENT_MAX): string[] {
  const me = userId.toLowerCase();
  return open
    .filter((w) => w.requestedBy?.userId?.toLowerCase() === me || (w.requesters ?? []).some((r) => r.userId?.toLowerCase() === me))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    .slice(0, max)
    .map((w) => clip(w.title, 140));
}
