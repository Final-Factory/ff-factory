import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Machine, PendingPermission, SessionInfo, StandingAgent, TranscriptEvent } from '../../../shared/types';
import { labelParts, needsYouForPerson, NOTICE_TAG, parseNotice, type Notice, type NoticeKind } from '../../../shared/notices';
import { parseReaction, reactionsByMessage } from '../../../shared/replies';
import { splitForYou } from '../../../shared/forYou';
import { personMessageView } from '../../../shared/personMessage';
import { checkAsk, isAskTool, type Ask } from '../../../shared/ask';
import { isTrivialReply, quietSeqs } from '../../../shared/quietTurns';
import { AskCard, markJump } from './AskCard';
import { holdReload } from '../freshness';
import { keptMap, useKeptState } from '../keep';
import { api } from '../api';
import { sessionRoute } from '../attention';
import { attempt, clearFocusEvent, focusEvent, focusPermission, sessionIndex, useStore } from '../store';
import { computerName, fmtClock, fmtCost, fmtDivider, fmtDuration, FREE_TEXT, navigate, sameTitle, useNow, type Route } from '../util';
import { AnsweredQuotes } from './AnsweredQuotes';
import { LocalImages, Markdown } from './Markdown';
import { fileUrl, ImageStrip, MentionedImages, uploadUrl } from './Images';
import { AttachmentList } from './Attachments';
import { prettyJson, summarizeToolInput, toolDisplayName, toolLabel, toolsSummary } from './toolSummary';
import { Icon, type IconName } from './ui';
import { NoticeAnswer, noticeLinks, NoticeDone, NoticeSourceContext, wordsLink } from './NoticeAnswer';
import { ChatActionsContext, glance, MessageActions, quoteLabel, Reactions, useActionsHost, type ChatActions } from './MessageActions';

type ToolUse = Extract<TranscriptEvent, { kind: 'tool_use' }>;
type ToolResult = Extract<TranscriptEvent, { kind: 'tool_result' }>;
type PermissionEv = Extract<TranscriptEvent, { kind: 'permission' }>;
type UserEv = Extract<TranscriptEvent, { kind: 'user' }>;
type SystemEv = Extract<TranscriptEvent, { kind: 'system' }>;
type AssistantEv = Extract<TranscriptEvent, { kind: 'assistant' }>;
type ThinkingEv = Extract<TranscriptEvent, { kind: 'thinking' }>;
type ResultEv = Extract<TranscriptEvent, { kind: 'result' }>;

/** One step inside a run of work: a tool call (with its result once it lands), a stray result, or thinking. */
type Step = { kind: 'tool'; use: ToolUse; result?: ToolResult } | { kind: 'orphan'; result: ToolResult } | { kind: 'thinking'; ev: ThinkingEv };

/**
 * What the transcript shows, in order. Tool calls and thinking between two messages fold into one
 * activity line; a finished turn's time and cost go on its last reply instead of a rule of their own;
 * a divider marks a gap of more than a quarter of an hour.
 */
type Item =
  | { type: 'divider'; key: string; label: string }
  | { type: 'user'; key: string; ev: UserEv }
  | { type: 'notice'; key: string; ev: UserEv | SystemEv }
  | { type: 'assistant'; key: string; ev: AssistantEv; end?: ResultEv }
  | { type: 'activity'; key: string; steps: Step[] }
  | { type: 'event'; key: string; ev: TranscriptEvent }
  /**
   * A question the orchestrator asked with buttons (ask_person, w1397): its tool call, drawn as the question. `answer`: the
   * seq of the first message the orchestrator wrote in that turn before it (since the turn began or its person last wrote),
   * which the chat brings into view with the card (w1632).
   */
  | { type: 'ask'; key: string; seq: number; ask: Ask; answer?: number };

const GAP_MS = 15 * 60_000;

/** The harness line that carries a reaction to the orchestrator, or the record that one was taken back (shared/replies.ts). */
const isReactionRecord = (e: TranscriptEvent) => (e.kind === 'system' || (e.kind === 'user' && e.from === 'system')) && !!parseReaction(e.text);

function buildItems(events: TranscriptEvent[], now: number): Item[] {
  const results = new Map<string, ToolResult>();
  const uses = new Set<string>();
  for (const e of events) {
    if (e.kind === 'tool_result') results.set(e.toolUseId, e);
    else if (e.kind === 'tool_use') uses.add(e.toolUseId);
  }
  const items: Item[] = [];
  let group: Step[] | null = null;
  let groupKey = '';
  let lastT: number | undefined;
  /** The reply a finished turn's time and cost belong to: the last one since the last message in. */
  let replyIdx = -1;
  /** The first message the orchestrator wrote since the turn began or its person last wrote: what a question card follows. */
  let answerSeq: number | undefined;
  const flush = () => {
    if (group?.length) items.push({ type: 'activity', key: groupKey, steps: group });
    group = null;
  };
  let lastDay = '';
  const divide = (e: TranscriptEvent) => {
    const t = Date.parse(e.t);
    if (lastT === undefined || t - lastT > GAP_MS) {
      const day = new Date(t).toDateString();
      items.push({ type: 'divider', key: `d${e.seq}`, label: day === lastDay ? fmtClock(e.t) : fmtDivider(e.t, now) });
      lastDay = day;
    }
    lastT = t;
  };
  for (const e of events) {
    if (e.kind === 'tool_result' && uses.has(e.toolUseId)) continue;
    // A call the tool refused (w1602: no previews in it) is no question: its card would offer buttons the orchestrator never asked.
    if (e.kind === 'tool_use' && !e.parentToolUseId && isAskTool(e.name) && !results.get(e.toolUseId)?.isError) {
      const checked = checkAsk(e.input);
      if ('ask' in checked) {
        flush();
        divide(e);
        items.push({ type: 'ask', key: `q${e.seq}`, seq: e.seq, ask: checked.ask, ...(answerSeq !== undefined ? { answer: answerSeq } : {}) });
        continue;
      }
    }
    if (e.kind === 'tool_use' ||e.kind === 'thinking' || e.kind === 'tool_result') {
      if (!group) {
        divide(e);
        group = [];
        groupKey = `a${e.seq}`;
      } else lastT = Date.parse(e.t);
      group.push(e.kind === 'tool_use' ? { kind: 'tool', use: e, result: results.get(e.toolUseId) } : e.kind === 'thinking' ? { kind: 'thinking', ev: e } : { kind: 'orphan', result: e });
      continue;
    }
    // A reaction is shown on the message it is on, not as a row of its own (w866).
    if (isReactionRecord(e)) continue;
    flush();
    if (e.kind === 'result') {
      lastT = Date.parse(e.t);
      if (e.ok && replyIdx >= 0) {
        const reply = items[replyIdx];
        if (reply.type === 'assistant') items[replyIdx] = { ...reply, end: e };
      } else if (!e.ok) items.push({ type: 'event', key: `e${e.seq}`, ev: e });
      replyIdx = -1;
      answerSeq = undefined;
      continue;
    }
    divide(e);
    if (e.kind === 'user') {
      items.push({ type: e.from === 'system' ? 'notice' : 'user', key: `u${e.seq}`, ev: e });
      replyIdx = -1;
      if (e.from === 'human') answerSeq = undefined;
    } else if (e.kind === 'system' && NOTICE_TAG.test(e.text)) {
      // w9224: display-only harness notices (kind 'system') render as the same notice row in the person's chat.
      items.push({ type: 'notice', key: `s${e.seq}`, ev: e });
    } else if (e.kind === 'assistant') {
      items.push({ type: 'assistant', key: `m${e.seq}`, ev: e });
      replyIdx = items.length - 1;
      answerSeq ??= e.seq;
    } else items.push({ type: 'event', key: `e${e.seq}`, ev: e });
  }
  flush();
  return items;
}

const seqsOf = (steps: Step[]) => steps.flatMap((s) => (s.kind === 'tool' ? [s.use.seq, s.result?.seq] : s.kind === 'orphan' ? [s.result.seq] : [s.ev.seq])).filter((x): x is number => x !== undefined);

/**
 * Where a chat was left: 'bottom' (follow new messages), or at a message: its `seq`, how far its top sat below the top of
 * the view (`off`), the newest seq then (`latest`), and the pixel offset (`top`) as a fallback. A pixel offset alone is
 * not the place once the chat is drawn again: it may be narrower (beside a panel), and its images load again, lazily (w1100).
 */
type Place = 'bottom' | { top: number; seq?: number; off: number; latest?: number };
type Held = Exclude<Place, 'bottom'>;
/** Where each chat was scrolled to, so leaving and coming back keeps the place. */
const scrollMemory = keptMap<Place>('scroll.chats');
/** How long after a chat is drawn again its place is held against content that loads late (images, diagrams), until the reader moves. */
const HOLD_MS = 4000;
/** Question cards whose answer the chat has brought into view once (w1632), by chat and seq: after that it follows the end as ever. */
const broughtUp = new Set<string>();
/** How far below the top edge the answer above a question card starts, px. */
const ANSWER_MARGIN = 8;
// The room the jump pill takes at the chat's bottom edge (.jump-pill: 36 px tall, 8 px up, and the faded foot around it).
const PILL_ZONE = 56;
/** How long the place is held after the view is resized (a phone turned, a keyboard opened): the layout may still be settling, a frame at a time. */
const RESIZE_HOLD_MS = 1500;
/** How long after the reader's own wheel, touch, pointer or key a scroll event is taken for theirs. */
const READER_MS = 1000;

const seqOf = (c: Element): number | undefined => {
  const v = c.getAttribute('data-seq') ?? c.getAttribute('data-seqs')?.trim().split(/\s+/)[0];
  const n = v === null || v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** The first message in view (the first row ending below the top edge that has a seq) and where its top sits. */
function placeOf(box: HTMLElement): { seq: number; off: number } | undefined {
  const kids = box.firstElementChild?.children;
  if (!kids) return undefined;
  const top = box.getBoundingClientRect().top;
  let lo = 0;
  let hi = kids.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (kids[mid].getBoundingClientRect().bottom > top + 1) hi = mid;
    else lo = mid + 1;
  }
  for (let i = lo; i < kids.length; i++) {
    const seq = seqOf(kids[i]);
    if (seq !== undefined) return { seq, off: Math.round(kids[i].getBoundingClientRect().top - top) };
  }
  return undefined;
}

/** Scroll so the row holding `p.seq` sits `p.off` below the top. False when that row is not drawn (yet). */
function alignTo(box: HTMLElement, p: Held): boolean {
  if (p.seq === undefined) return false;
  const want = String(p.seq);
  for (const c of Array.from(box.firstElementChild?.children ?? [])) {
    if (c.getAttribute('data-seq') !== want && c.getAttribute('data-seq2') !== want && !c.getAttribute('data-seqs')?.includes(` ${want} `)) continue;
    const delta = c.getBoundingClientRect().top - box.getBoundingClientRect().top - p.off;
    if (Math.abs(delta) >= 1) box.scrollTop += delta;
    return true;
  }
  return false;
}

/** Set on someone else's conversation (docs/orchestrators.md): its permission requests are theirs to answer. */
const ReadOnly = createContext<string | undefined>(undefined);

export const Transcript = memo(function Transcript({
  session,
  size = 'normal',
  empty,
  readOnlyFor,
  interactive,
  hideRoutine,
}: {
  session: SessionInfo;
  size?: 'normal' | 'large';
  empty?: ReactNode;
  /** Someone else's conversation: the name of the person who answers its permission requests. */
  readOnlyFor?: string;
  /** Your own orchestrator chat (w866): its messages take a Reply and emoji reactions. */
  interactive?: boolean;
  /** Quiet chat (w7859, shared/quietTurns.ts): leave out the routine harness turns. The transcript itself keeps them. */
  hideRoutine?: boolean;
}) {
  const events = useStore((s) => s.transcripts[session.id]);
  const me = useStore((s) => s.app?.me);
  const loaded = useStore((s) => !!s.loaded[session.id]);
  const streamed = useStore((s) => s.streaming[session.id]);
  // Quiet chat (w7859): a reply still streaming that is only "-" (a routine turn's) is not drawn, so it does not flash.
  const streaming = hideRoutine && streamed !== undefined && isTrivialReply(streamed) ? undefined : streamed;
  const focusId = useStore((s) => s.focusRequestId);

  // Quiet chat (w7859): the routine turns a person's chat hides. A search hit or a quote that points into one shows them all
  // again, until the box over the chat is flipped (w7859 review): a jump that finds nothing would look like a lost message.
  const [revealRoutine, setRevealRoutine] = useState(false);
  useEffect(() => setRevealRoutine(false), [hideRoutine]);
  const quiet = useMemo(() => (hideRoutine && !revealRoutine ? quietSeqs(events ?? []) : undefined), [events, hideRoutine, revealRoutine]);
  const focusSeq = useStore((s) => (s.focusEvent?.sessionId === session.id ? s.focusEvent.seq : undefined));
  useEffect(() => {
    if (focusSeq !== undefined && quiet?.has(focusSeq)) setRevealRoutine(true);
  }, [focusSeq, quiet]);
  const items = useMemo(() => {
    const all = events ?? [];
    return buildItems(quiet?.size ? all.filter((e) => !quiet.has(e.seq)) : all, Date.now());
  }, [events, quiet]);
  // w9956: in the portal owners' All projects chat, each notice's card (NoticeAnswer.tsx), by item key; elsewhere none.
  const noticeSource = useContext(NoticeSourceContext);
  const links = useMemo(
    () => (noticeSource ? noticeLinks(items.flatMap((it) => (it.type === 'notice' ? [{ key: it.key, n: noticeOfEv(it.ev), at: it.ev.t }] : [])), noticeSource) : undefined),
    [items, noticeSource],
  );
  // Reactions on each message (w866), kept as one object while they do not change so a message does not redraw for another's.
  const reactionsKey = useMemo(() => JSON.stringify([...reactionsByMessage((events ?? []).filter((e): e is Extract<TranscriptEvent, { kind: 'user' | 'system' }> => e.kind === 'user' || e.kind === 'system'))]), [events]);
  const actions = useMemo<ChatActions | undefined>(
    () => (session.kind === 'orchestrator' ? { sessionId: session.id, me, interactive: !!interactive, reactions: new Map(JSON.parse(reactionsKey) as [number, string[]][]) } : undefined),
    [session.kind, session.id, me?.userId, me?.displayName, interactive, reactionsKey],
  );
  // Images in the session's other messages (briefs, notices, a reply still streaming): the files, where it may show them.
  const liveImage = useMemo(() => (p: string) => fileUrl({ session: session.id }, p), [session.id]);

  const pendingById = useMemo(() => {
    const m = new Map<string, PendingPermission>();
    for (const p of session.pendingPermissions) m.set(p.requestId, p);
    return m;
  }, [session.pendingPermissions]);

  // Pending requests with no transcript row yet still need a card.
  const orphanPending = useMemo(() => {
    const seen = new Set((events ?? []).filter((e): e is PermissionEv => e.kind === 'permission').map((e) => e.requestId));
    return session.pendingPermissions.filter((p) => !seen.has(p.requestId));
  }, [events, session.pendingPermissions]);

  const running = session.status === 'running' || session.status === 'starting';
  const last = items.at(-1);
  const liveGroup = running && !streaming && last?.type === 'activity' ? last.key : undefined;
  // When the turn in flight started: the newest message in (reverse scan without copying all 8,000 events).
  const turnStart = useMemo(() => {
    if (!events) return undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].kind === 'user') return events[i].t;
    }
    return undefined;
  }, [events]);

  // ---- scrolling: stick to the bottom, remember the place per chat, offer a way back down ----
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [jump, setJump] = useState<'none' | 'far' | 'new'>('none');
  // The place being brought back and held: `pending` until its row is drawn, `hold` while late content may still move it.
  const pending = useRef<Held | null>(null);
  const hold = useRef<{ place: Held; until: number } | null>(null);
  // Size and position at the last scroll event: an event after the content grew, with nothing scrolled up, is the page growing, not the reader leaving the bottom.
  const lastTop = useRef(0);
  const lastHeight = useRef(0);
  // The view's own size at the last look: a scroll event that comes with another size is the layout moving the view (a phone turned, a keyboard opened), not the reader (w1164).
  const lastBox = useRef({ w: 0, h: 0 });
  const sessionNow = useRef(session.id);
  sessionNow.current = session.id;
  const latestSeq = useRef(0);
  latestSeq.current = events?.at(-1)?.seq ?? 0;
  const seenLatest = useRef(latestSeq.current);
  const loadedNow = useRef(loaded);
  loadedNow.current = loaded;

  // The chat's last row and where it sat in the view at the last look: a reader's scroll moves it, the layout moving
  // scrollTop (content above it drawn smaller, w1641) does not.
  const lastRow = useRef<{ row: Element; at: number } | null>(null);
  // When the reader last turned a wheel, touched, pressed a pointer or a key in the chat.
  const readerAt = useRef(-Infinity);

  const track = (el: HTMLElement) => {
    lastTop.current = el.scrollTop;
    lastHeight.current = el.scrollHeight;
    lastBox.current = { w: el.clientWidth, h: el.clientHeight };
    const row = el.firstElementChild?.lastElementChild;
    lastRow.current = row ? { row, at: row.getBoundingClientRect().top - el.getBoundingClientRect().top } : null;
  };

  /** The last row is where it was in the view: nobody scrolled, the layout moved scrollTop. */
  const rowStayed = (el: HTMLElement) => {
    const l = lastRow.current;
    return !!l && l.row.isConnected && Math.abs(l.row.getBoundingClientRect().top - el.getBoundingClientRect().top - l.at) < 2;
  };

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    markFoot(el);
    // The view was resized and the browser moved its scroll position to fit (WebKit tells us before the ResizeObserver below
    // does): the reader did not scroll, so neither the bottom they were pinned to nor the place they were at is theirs to
    // forget. The ResizeObserver puts both back.
    if (el.clientWidth !== lastBox.current.w || el.clientHeight !== lastBox.current.h) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const grew = el.scrollHeight > lastHeight.current;
    const down = el.scrollTop >= lastTop.current;
    // WebKit has no scroll anchoring: content above the view drawn smaller (a diagram that failed, w1641) pulls scrollTop down
    // to the new end, and when a picture at the end loads before this event is handled, the content grew and the view went up,
    // as when the reader scrolls up. Only the reader moves the rows on screen.
    const stayed = atBottom.current && rowStayed(el);
    // And with the chat's size changed and nothing from the reader just before, the layout moved scrollTop (w1758: on CI a
    // block above drawn smaller while a picture at the end loaded moved the last row a few px, so `stayed` missed it, and
    // the chat stopped following 236 px short of the end, in Chromium too).
    const layout = el.scrollHeight !== lastHeight.current && performance.now() - readerAt.current > READER_MS;
    track(el);
    if (atBottom.current && ((grew && down) || stayed || layout)) {
      // Late content (a lazy image, a diagram) pushed the end away before this event was handled: still following, so follow.
      el.scrollTo({ top: el.scrollHeight });
      track(el);
      return;
    }
    atBottom.current = dist < 80;
    // While a place is being brought back, the scrolling is ours: what is remembered stays the place the reader left.
    if (atBottom.current || !(hold.current || pending.current)) {
      const at = atBottom.current ? undefined : placeOf(el);
      scrollMemory.set(session.id, atBottom.current ? 'bottom' : { top: el.scrollTop, seq: at?.seq, off: at?.off ?? 0, latest: latestSeq.current });
    }
    setJump((j) => (atBottom.current ? 'none' : j === 'new' ? 'new' : dist > el.clientHeight * 0.6 ? 'far' : 'none'));
  };

  // The reader takes over: nothing is held against them.
  const released = () => {
    hold.current = null;
    readerAt.current = performance.now();
  };

  // The question card the chat ends on (ask_person), with the answer the orchestrator wrote before it in that turn, if any.
  const endAsk = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.type === 'ask') return { seq: it.seq, answer: it.answer };
      if (it.type !== 'notice' && it.type !== 'divider' && it.type !== 'activity' && it.type !== 'event') return undefined;
    }
    return undefined;
  }, [items]);

  /**
   * Follow the chat's end. A turn that answers and then asks with buttons (w1632, lothsahn: "you didn't answer my question
   * in our chat ... And instead you posted a question for me"): on a phone the card fills the screen, so the bottom showed
   * the card and the answer sat above the top edge. When the answer and the card do not fit together, the view starts at
   * the answer instead, the card below it and the "New messages" pill pointing down; once per card, so scrolling down to
   * the card is not undone. The pill goes there too: a tap on it while reading lands on the new answer, not past it on the
   * card, and a tap on an answer button just after (one that slid under the finger) is not taken as a choice (`markJump`).
   */
  const followEnd = (smooth = false) => {
    const el = scroller.current;
    const a = endAsk;
    const key = a && `${session.id}:${a.seq}`;
    if (el && a && a.answer !== undefined && key && !broughtUp.has(key)) {
      const row = Array.from(el.firstElementChild?.children ?? []).find((c) => c.getAttribute('data-seq') === String(a.answer));
      if (row) {
        broughtUp.add(key);
        if (broughtUp.size > 200) broughtUp.delete(broughtUp.values().next().value!);
        const box = el.getBoundingClientRect().top - el.scrollTop;
        const rowTop = row.getBoundingClientRect().top - box;
        let top = rowTop - ANSWER_MARGIN;
        if (top < el.scrollHeight - el.clientHeight - 1) {
          // The pill must not sit on the question's first line: the question shows clear above the pill (scrolled down, if
          // the answer's first line stays on screen), else the card starts below the screen, the pill pointing down to it.
          const card = el.querySelector(`.ask[data-seq="${a.seq}"]`);
          const q = card?.querySelector('.ask-q') ?? card;
          const h = el.clientHeight;
          if (card && q) {
            const cardTop = card.getBoundingClientRect().top - box;
            const qBottom = Math.min(q.getBoundingClientRect().bottom - box, cardTop + 2 * PILL_ZONE);
            if (cardTop < top + h && qBottom > top + h - PILL_ZONE) {
              const down = qBottom + PILL_ZONE - h;
              top = down <= rowTop ? down : Math.max(0, cardTop - h - ANSWER_MARGIN);
            }
          }
          atBottom.current = false;
          pending.current = { top, seq: a.answer, off: rowTop - top, latest: a.answer };
          restore();
          return;
        }
      }
    }
    scrollToBottom(smooth);
  };

  const scrollToBottom = (smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    pending.current = null;
    hold.current = null;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    atBottom.current = true;
    track(el);
    scrollMemory.set(session.id, 'bottom');
    setJump('none');
  };

  const holdRaf = useRef(0);
  useEffect(() => () => cancelAnimationFrame(holdRaf.current), []);

  // The remembered place, once its row is drawn; if the chat loaded without it (older than what was fetched), the pixel offset.
  const restore = () => {
    const el = scroller.current;
    const p = pending.current;
    if (!el || !p) return;
    if (alignTo(el, p)) {
      pending.current = null;
      const h = { place: p, until: performance.now() + HOLD_MS };
      hold.current = h;
      track(el);
      // Content above can change without the chat's size changing (a row grows as another shrinks), and the browser's own
      // scroll anchoring stands down after a script moved the view: so look at every frame, until the reader takes over.
      cancelAnimationFrame(holdRaf.current);
      const frame = () => {
        if (hold.current !== h || performance.now() > h.until) return;
        alignTo(el, p);
        holdRaf.current = requestAnimationFrame(frame);
      };
      holdRaf.current = requestAnimationFrame(frame);
      if (p.latest !== undefined && latestSeq.current > p.latest) setJump('new');
    } else if (loadedNow.current) {
      pending.current = null;
      if (el.scrollHeight > el.clientHeight) {
        el.scrollTop = p.top;
        atBottom.current = false;
        track(el);
      } else scrollToBottom();
    }
  };

  // A chat on screen: where it was left, else the bottom.
  useLayoutEffect(() => {
    const saved = scrollMemory.get(session.id);
    pending.current = null;
    hold.current = null;
    seenLatest.current = latestSeq.current;
    if (saved && saved !== 'bottom') {
      atBottom.current = false;
      pending.current = saved;
      restore();
    } else {
      atBottom.current = true;
      followEnd();
    }
  }, [session.id]);

  useLayoutEffect(() => {
    const fresh = latestSeq.current > seenLatest.current;
    seenLatest.current = latestSeq.current;
    if (pending.current) restore();
    else if (atBottom.current) followEnd();
    else if (fresh || streaming || orphanPending.length) setJump('new');
  }, [items.length, streaming, orphanPending.length, loaded]);

  // Sending a message from this page's composer takes you to it, also from further up the chat where you scrolled to reply to an older message (w866).
  const showLatest = useStore((st) => st.showLatest[session.id]);
  useLayoutEffect(() => {
    if (showLatest) scrollToBottom();
  }, [showLatest]);

  // Content that grows after layout (markdown, images, opened rows), and the box shrinking (a keyboard, the
  // iPad's shortcut bar, the details panel), keep us pinned to the bottom.
  useEffect(() => {
    const box = scroller.current;
    const el = box?.firstElementChild;
    if (!box || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const resized = box.clientWidth !== lastBox.current.w || box.clientHeight !== lastBox.current.h;
      if (atBottom.current) {
        box.scrollTo({ top: box.scrollHeight });
        track(box);
      } else if (pending.current) restore();
      else if (hold.current && performance.now() < hold.current.until) alignTo(box, hold.current.place);
      else if (resized) {
        // A phone turned, a keyboard opened, a window resized: the rows wrap differently, so the same pixel offset is another
        // message. Put the message the reader was at back where it sat on the screen (w1164).
        const at = scrollMemory.get(sessionNow.current);
        // Held for a moment, so that the scrolling this does is not taken for the reader moving: a message partly above the top
        // edge may now be wholly above it, and the first one in view another, which would become the place to go back to.
        if (at && at !== 'bottom' && alignTo(box, at)) hold.current = { place: at, until: performance.now() + RESIZE_HOLD_MS };
        track(box);
      } else {
        // Content above drawn bigger or smaller (a picture loading, a diagram) under a reader scrolled up: Chromium's scroll
        // anchoring keeps the rows still and says so with a scroll event; WebKit moves the rows and says nothing. What the
        // reader sees now is the place to come back to (w1758: on CI pictures above loaded just after the reader scrolled,
        // the rows moved 137 px down, and a reload put them back where they had been before).
        const was = scrollMemory.get(sessionNow.current);
        const at = placeOf(box);
        if (was && was !== 'bottom' && at) scrollMemory.set(sessionNow.current, { ...was, top: box.scrollTop, seq: at.seq, off: at.off });
      }
      // Whatever was done, the new size is the one scroll events are measured against.
      lastBox.current = { w: box.clientWidth, h: box.clientHeight };
    });
    ro.observe(el);
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // "Needs you" jump target.
  useEffect(() => {
    if (!focusId || !pendingById.has(focusId)) return;
    const el = scroller.current?.querySelector(`[data-request-id="${CSS.escape(focusId)}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1600);
      focusPermission(null);
    }
  }, [focusId, pendingById, items.length]);

  // A search hit: scroll to that event (or the activity line holding it, which opens itself) and flash it.
  const focus = useStore((s) => s.focusEvent);
  useEffect(() => {
    if (!focus || focus.sessionId !== session.id) return;
    const root = scroller.current;
    const el = (root?.querySelector(`[data-seq="${focus.seq}"], [data-seq2="${focus.seq}"]`) ?? root?.querySelector(`[data-seqs~="${focus.seq}"]`)) as HTMLElement | null | undefined;
    if (!el) return;
    atBottom.current = false;
    pending.current = null;
    hold.current = null;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1800);
    clearFocusEvent();
  }, [focus, items.length, session.id]);

  const isEmpty = loaded && items.length === 0 && !streaming && orphanPending.length === 0;

  return (
    <ReadOnly.Provider value={readOnlyFor}>
    <ChatActionsContext.Provider value={actions}>
    <LocalImages.Provider value={liveImage}>
    <div className={`transcript transcript-${size}${jump !== 'none' ? ' is-up' : ''}`}>
      <div className="transcript-scroll" ref={scroller} onScroll={onScroll} onWheel={released} onTouchStart={released} onPointerDown={released} onKeyDown={released}>
        <div className="transcript-inner">
          {!loaded && !events && (
            <div className="transcript-loading">
              <span className="spinner" /> Loading the conversation…
            </div>
          )}
          {isEmpty && (empty ?? <div className="transcript-empty">No messages yet.</div>)}
          {items.map((it) => (
            <ItemView key={it.key} it={it} sessionId={session.id} pending={pendingById} live={it.key === liveGroup} owner={session.requestedBy?.userId} link={links?.get(it.key)} />
          ))}
          {orphanPending.map((p) => (
            <PermissionCard key={p.requestId} sessionId={session.id} requestId={p.requestId} toolName={p.toolName} input={p.input} reason={p.reason} pending />
          ))}
          {streaming && (
            <div className="msg msg-assistant msg-streaming">
              <Markdown text={streaming} />
            </div>
          )}
          {running && !streaming && !liveGroup && <WorkingIndicator detail={session.statusDetail} since={turnStart} />}
        </div>
      </div>
      {jump !== 'none' && (
        <JumpPill
          fresh={jump === 'new'}
          label={endAsk && !streaming ? 'Question below' : 'New messages'}
          onJump={() => {
            markJump();
            followEnd(true);
          }}
        />
      )}
    </div>
    </LocalImages.Provider>
    </ChatActionsContext.Provider>
    </ReadOnly.Provider>
  );
});

/**
 * Marks a chat's scroller while its last line is out of view (w8982): its foot then fades (styles.css, "The chat's
 * foot"), so a line cut by the edge fades out instead of losing half its letters. Set on the element itself, not
 * through React: it changes on every scroll event, and a render per event would cost the chat.
 */
export function markFoot(el: HTMLElement) {
  const off = el.scrollHeight - el.scrollTop - el.clientHeight > 1;
  if (off !== (el.dataset.offEnd === '')) {
    if (off) el.dataset.offEnd = '';
    else delete el.dataset.offEnd;
  }
}

/** The pill at a chat's bottom edge while the latest line is out of view; with `fresh`, it says new lines came (w8929: shared with the All projects chat). */
export function JumpPill({ fresh, label, onJump }: { fresh: boolean; label: string; onJump: () => void }) {
  return (
    <button className={`jump-pill${fresh ? ' has-new' : ''}`} onClick={onJump} aria-label="Jump to latest" title="Jump to the latest message">
      {fresh && <span>{label}</span>}
      <Icon name="arrowDown" size={16} />
    </button>
  );
}

/** The tag of an orchestrator's "[for you]" message (w3253; w8929: shared with the All projects chat). */
export function ForYouTag({ title = 'Your orchestrator marked it for you' }: { title?: string }) {
  return (
    <span className="msg-for-you" title={title} data-testid="for-you-tag">
      For you
    </span>
  );
}

const ItemView = memo(function ItemView({ it, sessionId, pending, live, owner, link }: { it: Item; sessionId: string; pending: Map<string, PendingPermission>; live: boolean; owner?: string; link?: string }) {
  switch (it.type) {
    case 'divider':
      return (
        <div className="tr-divider" role="separator">
          <span>{it.label}</span>
        </div>
      );
    case 'user':
      return it.ev.from === 'orchestrator' ? <Brief ev={it.ev} /> : <UserMessage ev={it.ev} sessionId={sessionId} owner={owner} />;
    case 'notice':
      return <NoticeRow ev={it.ev} link={link} />;
    case 'assistant':
      return <AssistantMessage ev={it.ev} end={it.end} sessionId={sessionId} />;
    case 'ask':
      return <AskCard seq={it.seq} ask={it.ask} sessionId={sessionId} />;
    case 'activity':
      return <ActivityGroup steps={it.steps} sessionId={sessionId} live={live} />;
    case 'event':
      return <EventRow ev={it.ev} sessionId={sessionId} pending={pending} />;
  }
});

function WorkingIndicator({ detail, since }: { detail?: string; since?: string }) {
  const now = useNow(1000);
  const secs = since ? Math.max(0, Math.round((now - Date.parse(since)) / 1000)) : 0;
  return (
    <div className="working" role="status">
      <span className="working-bars" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      <span>{detail || 'Working'}</span>
      {since && secs >= 5 && <span className="working-time">{fmtDuration(secs * 1000)}</span>}
    </div>
  );
}

// ---------------------------------------------------------------- messages

/**
 * A person's message. Its author shows above it when that is news: always in the shared orchestrator chat (no
 * owner), and in an agent's chat when someone other than the person it works for (`owner`) wrote it.
 */
function UserMessage({ ev, sessionId, owner }: { ev: UserEv; sessionId: string; owner?: string }) {
  const author = ev.requestedBy && ev.requestedBy.userId !== owner ? ev.requestedBy : undefined;
  const chat = useContext(ChatActionsContext);
  const host = useActionsHost(!!chat?.interactive);
  // A reply carries the message it answers after their words (shared/replies.ts): the words are the bubble, the quote sits above it.
  // A message from Claude Code or Desktop starts with its client's label line (w1021): shown as a tag, not as text.
  // A message dictated with the page's mic starts with the voice line (w8923): shown as a mic tag.
  // A reply sent straight to another person from the bubble over the message box carries FF Factory's note (w1831): a tag.
  const { words, quote, via, sentTo, voice } = useMemo(() => personMessageView(ev.text), [ev.text]);
  const q = quote && quoteLabel(quote.from, quote.excerpt, chat?.me?.displayName);
  const mine = !ev.requestedBy || ev.requestedBy.userId === chat?.me?.userId;
  return (
    <div className={`msg msg-user${host.open ? ' actions-open' : ''}`} data-seq={ev.seq} ref={host.ref} onClick={host.onClick}>
      {chat && <MessageActions seq={ev.seq} from={mine ? 'You' : (ev.requestedBy?.displayName ?? 'Them')} excerpt={glance(words)} onDone={host.close} />}
      <time className="msg-side-time" dateTime={ev.t} title={new Date(ev.t).toLocaleString()}>
        {fmtClock(ev.t)}
      </time>
      <div className="msg-user-body">
        {author && (
          <span className="msg-author" title={author.userId} data-testid="msg-author">
            {author.displayName}
          </span>
        )}
        {q && quote && <ReplyQuote sessionId={sessionId} seq={quote.seq} from={q.from} text={q.text} />}
        {ev.images?.length ? <ImageStrip items={ev.images.map((r, i) => ({ src: uploadUrl(sessionId, r), name: `image-${ev.seq}-${i + 1}.${r.mediaType.split('/')[1]}` }))} /> : null}
        {ev.attachments?.length ? <AttachmentList items={ev.attachments} /> : null}
        {words && (
          <div className="bubble">
            <div className="bubble-text">{words}</div>
          </div>
        )}
        {voice && (
          <span className="msg-via msg-sent" title="Dictated: your orchestrator reads it as speech, with misheard words likely" data-testid="msg-voice">
            <Icon name="mic" size={11} /> voice
          </span>
        )}
        {via && (
          <span className="msg-via" title="Sent from outside this page" data-testid="msg-via">
            via {via}
          </span>
        )}
        {sentTo && (
          <span className="msg-via msg-sent" title={`Sent straight to ${sentTo.displayName}, as your orchestrator's message_person sends; your orchestrator has it too`} data-testid="msg-sent">
            <Icon name="check" size={11} /> Sent to {sentTo.displayName}
          </span>
        )}
        <Reactions seq={ev.seq} />
      </div>
    </div>
  );
}

/** The message a reply answers, above it (w866): who said it and a line of it; pressing it goes to that message. */
function ReplyQuote({ sessionId, seq, from, text }: { sessionId: string; seq: number; from: string; text: string }) {
  return (
    <button type="button" className="reply-quote" data-testid="reply-quote" title="Go to the message" onClick={() => focusEvent(sessionId, seq)}>
      <Icon name="reply" size={12} />
      <span className="reply-quote-from">{from}</span>
      <span className="reply-quote-text">{text || '(no text)'}</span>
    </button>
  );
}

/** A message the orchestrator sent this agent: its brief or a follow-up. Long ones are folded. */
function Brief({ ev }: { ev: UserEv }) {
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = body.current;
    if (el) setLong(el.scrollHeight > el.clientHeight + 4);
  }, [ev.text]);
  return (
    <div className={`brief${long ? ' is-long' : ''}${open ? ' open' : ''}`} data-seq={ev.seq}>
      <div className="brief-head">
        <Icon name="chat" size={13} />
        <span>From the orchestrator{ev.requestedBy ? `, for ${ev.requestedBy.displayName}` : ''}</span>
        <time dateTime={ev.t} title={new Date(ev.t).toLocaleString()}>
          {fmtClock(ev.t)}
        </time>
      </div>
      <div className="brief-body" ref={body}>
        <Markdown text={ev.text} />
      </div>
      {ev.attachments?.length ? <AttachmentList items={ev.attachments} /> : null}
      {(long || open) && (
        <button className="link-btn brief-more" onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
}

function AssistantMessage({ ev, end, sessionId }: { ev: AssistantEv; end?: ResultEv; sessionId: string }) {
  // The copies kept with the transcript once the server has them (server/inlineImages.ts); until then, the files.
  const src = useMemo(() => {
    const kept = new Map((ev.images ?? []).flatMap((i) => (i.path ? [[i.path, uploadUrl(sessionId, i)] as const] : [])));
    return (p: string) => kept.get(p) ?? fileUrl({ session: sessionId }, p);
  }, [ev.images, sessionId]);
  const chat = useContext(ChatActionsContext);
  const host = useActionsHost(!!chat?.interactive);
  const forYou = useMemo(() => splitForYou(ev.text), [ev.text]);
  return (
    <div className={`msg msg-assistant${host.open ? ' actions-open' : ''}`} data-seq={ev.seq} data-turn-end={end ? (end.ok ? 'ok' : 'stopped') : undefined} ref={host.ref} onClick={host.onClick}>
      {chat && <MessageActions seq={ev.seq} from="Orchestrator" excerpt={glance(forYou.text)} onDone={host.close} />}
      {/* A message that waits for its person (w3253): its mark shows as a tag, and it sits in the bubble over the message box. */}
      {forYou.forYou && <ForYouTag title="It waits over your message box until you reply to it or clear it" />}
      <LocalImages.Provider value={src}>
        <Markdown text={forYou.text} />
      </LocalImages.Provider>
      <MentionedImages text={ev.text} src={src} />
      <Reactions seq={ev.seq} />
      <div className="msg-meta">
        <time dateTime={ev.t} title={new Date(ev.t).toLocaleString()}>
          {fmtClock(ev.t)}
        </time>
        {end && (
          <span title={`${end.turns} model turn${end.turns === 1 ? '' : 's'}`}>
            {fmtDuration(end.durationMs)} · {fmtCost(end.costUsd)}
          </span>
        )}
      </div>
    </div>
  );
}

const EventRow = memo(function EventRow({ ev, sessionId, pending }: { ev: TranscriptEvent; sessionId: string; pending: Map<string, PendingPermission> }) {
  switch (ev.kind) {
    case 'result':
      return (
        <div className="turn-stopped" data-seq={ev.seq}>
          <Icon name="stop" size={12} />
          <span>
            Turn stopped{ev.text && ev.text !== 'done' ? `: ${ev.text.replace(/^stopped:\s*/, '')}` : ''}
          </span>
          <span className="dim">
            {fmtDuration(ev.durationMs)} · {fmtCost(ev.costUsd)}
          </span>
        </div>
      );
    case 'system':
      return (
        <div className="sys-line" data-seq={ev.seq}>
          {ev.text}
        </div>
      );
    case 'error':
      return (
        <div className="err-line" data-seq={ev.seq}>
          <strong>Error</strong> {ev.text}
        </div>
      );
    case 'permission': {
      const isPending = !ev.decision && pending.has(ev.requestId);
      const p = pending.get(ev.requestId);
      return <PermissionCard sessionId={sessionId} requestId={ev.requestId} toolName={ev.toolName} input={ev.input} reason={p?.reason ?? ev.reason} pending={isPending} decision={ev.decision} decidedBy={ev.decidedBy?.displayName} />;
    }
    case 'tool_result':
      return (
        <div className={`tool tool-orphan${ev.isError ? ' tool-error' : ''}`} data-seq={ev.seq}>
          <div className="tool-head static">
            <span className="tool-name">result</span>
            <span className="tool-summary">{ev.text.split('\n')[0]}</span>
          </div>
        </div>
      );
    default:
      return null;
  }
});

// ---------------------------------------------------------------- harness notices

/** The icon of each kind of notice, here and in the All projects chat (MasterView). */
export const NOTICE_ICON: Record<NoticeKind, IconName> = {
  'worker-done': 'bot',
  'worker-permission': 'bell',
  heartbeat: 'pulse',
  'unity-blocked': 'alert',
  'delegation-request': 'inbox',
  'auto-started': 'bot',
  'auto-finished': 'check',
  'auto-expired': 'clock',
  reminder: 'clock',
  run: 'play',
  restarted: 'refresh',
  'restart-pending': 'refresh',
  'restart-cancelled': 'refresh',
  resumed: 'refresh',
  dispatch: 'inbox',
  'work-request': 'inbox',
  'work-update': 'inbox',
  ledger: 'clock',
  'person-message': 'chat',
  'needs-you': 'bell',
  other: 'info',
};

/** What a notice names, as the page knows it now: each one only, so a row re-renders when its own things change. */
interface NoticeRefs {
  s?: SessionInfo;
  m?: Machine;
  standing?: StandingAgent;
  orchestratorId?: string;
}

function useNoticeRefs(n: Notice): NoticeRefs {
  return {
    s: useStore((st) => (n.sessionId && st.app ? sessionIndex(st.app.sessions).get(n.sessionId) : undefined)),
    m: useStore((st) => (n.machineId ? st.app?.machines.find((x) => x.id === n.machineId) : undefined)),
    standing: useStore((st) => (n.kind === 'delegation-request' ? st.app?.standingAgents.find((x) => x.name === n.standingName) : undefined)),
    orchestratorId: useStore((st) => st.app?.orchestratorId),
  };
}

/** A notice's line with today's names (a session's title, a sandbox's label), and where it points. */
function describeNotice(n: Notice, { s, m, standing, orchestratorId }: NoticeRefs): { text: string; route?: Route; where?: string } {
  const agent = s?.title ?? n.agentTitle;
  const placeName = m ? computerName(m) : (n.sandboxId ?? n.machineId);
  const where = placeName && !(agent && sameTitle(agent, placeName)) ? placeName : undefined;
  const route: Route | undefined = s && orchestratorId !== undefined ? sessionRoute(s, { orchestratorId }) : m ? { view: 'machine', machineId: m.id } : undefined;
  switch (n.kind) {
    case 'worker-done':
      return { text: `${agent ?? 'A worker'} finished a turn`, route, where };
    case 'worker-permission':
      return { text: `${agent ?? 'A worker'} wants to use ${n.tool}${n.detail ? `: ${n.detail}` : ''}`, route, where };
    case 'unity-blocked':
      return { text: `${n.summary}${placeName ? ` in ${placeName}` : ''}` };
    case 'delegation-request':
      return { text: n.summary, route: standing ? { view: 'agent', agentId: standing.id, tab: 'delegations' } : undefined };
    case 'auto-started':
    case 'auto-finished':
      return { text: n.summary, route, where: placeName };
    case 'dispatch':
    case 'needs-you':
    case 'work-request':
    case 'work-update':
      // The request on the dispatcher's page (docs/orchestrators.md).
      return { text: n.summary, route: n.workId ? { view: 'dispatcher', tab: n.workId } : { view: 'dispatcher' } };
    case 'person-message':
      // The sender's own chat (read only here), where their side of it is.
      return { text: n.summary, route: n.fromUserId ? { view: 'chat', userId: n.fromUserId } : undefined };
    default:
      return { text: n.summary, route };
  }
}

/** A notice's parsed form, kept with its event: the portal's All projects chat works out every notice's card per read (w9956). */
const parsedNotices = new WeakMap<UserEv | SystemEv, Notice>();
function noticeOfEv(ev: UserEv | SystemEv): Notice {
  let n = parsedNotices.get(ev);
  if (!n) parsedNotices.set(ev, (n = parseNotice(ev.text)));
  return n;
}

/**
 * A message from the harness, not from the user: one quiet line with an icon; amber when it needs the user. w9956: in the
 * portal owners' All projects chat, `link` (NoticeAnswer.tsx noticeLinks) adds what the notice offers (Allow and Deny,
 * Approve, Answer) or how it was answered, as the All projects chat without the portal grant does (MasterView, w8979, w9012).
 */
function NoticeRow({ ev, link }: { ev: UserEv | SystemEv; link?: string }) {
  const n = noticeOfEv(ev);
  const card = useMemo(() => (link ? wordsLink(link) : undefined), [link]);
  const src = useContext(NoticeSourceContext);
  const d = describeNotice(n, useNoticeRefs(n));
  // A message from another person, or a question for you (w1378), is to be read, not skimmed: it starts open.
  const [open, setOpen] = useState(n.kind === 'person-message' || n.kind === 'needs-you');
  const chat = useContext(ChatActionsContext);
  const host = useActionsHost(!!chat?.interactive);
  const tag = NOTICE_TAG.exec(ev.text)?.[1];
  return (
    <div className={`notice${n.attention ? ' notice-attn' : ''}${open ? ' open' : ''}${host.open ? ' actions-open' : ''}`} data-seq={ev.seq} ref={host.ref} onClick={host.onClick}>
      {chat && <MessageActions seq={ev.seq} from={tag ? tag[0].toUpperCase() + tag.slice(1) : 'Notice'} excerpt={glance(d.text)} onDone={host.close} />}
      <div className="notice-row">
        <button
          className="notice-head"
          onClick={() => {
            setOpen(!open);
            host.toggle?.();
          }}
          aria-expanded={open}
          title={open ? 'Hide the full text' : 'Show the full text'}
        >
          <Icon name={NOTICE_ICON[n.kind]} size={14} />
          <span className="notice-text">
            {d.text}
            {d.where && <span className="notice-where"> · {d.where}</span>}
          </span>
          <time dateTime={ev.t} title={new Date(ev.t).toLocaleString()}>
            {fmtClock(ev.t)}
          </time>
        </button>
        {d.route && (
          <button className="notice-open" onClick={() => navigate(d.route!)} title="Open it">
            Open <Icon name="chevron" size={11} />
          </button>
        )}
      </div>
      {open && (
        <div className="notice-body">
          {n.answers && <AnsweredQuotes answers={n.answers} whose={n.toName && n.toName !== chat?.me?.displayName ? `${n.toName}'s` : 'your'} />}
          {/* w9011: a question reads as the All projects chat words it (shared/notices.ts needsYouForPerson): the person's
              parts under their labels, not how its orchestrator is to ask it. */}
          {n.kind === 'needs-you' && n.body ? (
            <Markdown text={labelParts(needsYouForPerson(n.body))} />
          ) : n.kind === 'worker-done' || n.kind === 'auto-finished' || n.kind === 'needs-you' ? (
            <Markdown text={n.body ?? ev.text} />
          ) : (
            <div className="pre-wrap">{n.body ?? ev.text}</div>
          )}
        </div>
      )}
      {card?.state === 'done' && <NoticeDone link={card} testId={`notice-${ev.seq}`} />}
      {card?.state === 'waiting' && src && <NoticeAnswer link={card} answerer={src.answerer} testId={`notice-${ev.seq}-answer`} />}
      <Reactions seq={ev.seq} />
    </div>
  );
}

// ---------------------------------------------------------------- tool calls and thinking

const RESULT_PREVIEW = 1600;

function resultImages(sessionId: string, result: ToolResult) {
  return (result.images ?? []).map((r, i) => ({ src: uploadUrl(sessionId, r), name: `result-${result.seq}-${i + 1}.${r.mediaType.split('/')[1]}` }));
}

/** A run of tool calls and thinking as one line: "Used 3 tools · list sandboxes, …"; opens to the calls. */
const ActivityGroup = memo(function ActivityGroup({ steps, sessionId, live }: { steps: Step[]; sessionId: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const seqs = seqsOf(steps);
  const focus = useStore((s) => s.focusEvent);
  useEffect(() => {
    if (focus?.sessionId === sessionId && seqs.includes(focus.seq)) setOpen(true);
  }, [focus]);
  const calls = steps.filter((s): s is Extract<Step, { kind: 'tool' }> => s.kind === 'tool');
  const tools = steps.filter((s) => s.kind !== 'thinking').length;
  const thoughts = steps.length - tools;
  const failed = steps.filter((s) => (s.kind === 'tool' ? s.result?.isError : s.kind === 'orphan' ? s.result.isError : false)).length;
  const inFlight = live ? calls.findLast((s) => !s.result) : undefined;
  const images = steps.flatMap((s) => (s.kind === 'tool' && s.result ? resultImages(sessionId, s.result) : s.kind === 'orphan' ? resultImages(sessionId, s.result) : []));
  const one = calls.length === 1 && tools === 1 ? calls[0] : undefined;
  const label = inFlight
    ? `Running ${toolLabel(inFlight.use.name)}…`
    : tools
      ? `${thoughts ? 'Thought, used' : 'Used'} ${tools} tool${tools === 1 ? '' : 's'}`
      : 'Thought';
  const names = one ? `${toolLabel(one.use.name)}${summarizeToolInput(one.use.name, one.use.input) ? `: ${summarizeToolInput(one.use.name, one.use.input)}` : ''}` : toolsSummary(calls.map((s) => s.use.name));
  return (
    <div className={`activity${open ? ' open' : ''}${live ? ' live' : ''}`} data-seqs={` ${seqs.join(' ')} `}>
      <button className="activity-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name="chevron" size={12} />
        {inFlight ? <span className="spinner spinner-sm" /> : <Icon name={tools ? 'tools' : 'bulb'} size={13} />}
        <span className="activity-label">{label}</span>
        {tools > 0 && names && <span className="activity-names">{names}</span>}
        {failed > 0 && <span className="activity-failed">{failed} failed</span>}
      </button>
      {!open && images.length > 0 && <ImageStrip items={images} />}
      {open && (
        <div className="activity-body">
          {steps.map((s) =>
            s.kind === 'tool' ? (
              <ToolRow key={s.use.seq} use={s.use} result={s.result} sessionId={sessionId} />
            ) : s.kind === 'orphan' ? (
              <EventRow key={s.result.seq} ev={s.result} sessionId={sessionId} pending={EMPTY} />
            ) : (
              <Thinking key={s.ev.seq} ev={s.ev} />
            ),
          )}
        </div>
      )}
    </div>
  );
});

const EMPTY = new Map<string, PendingPermission>();

function Thinking({ ev }: { ev: ThinkingEv }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`thinking${open ? ' open' : ''}`} data-seq={ev.seq}>
      <button className="thinking-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name="chevron" size={11} /> <span className="thinking-label">Thinking</span>
        {!open && <span className="thinking-peek">{ev.text.replace(/\s+/g, ' ').slice(0, 160)}</span>}
      </button>
      {open && <div className="thinking-body">{ev.text}</div>}
    </div>
  );
}

const ToolRow = memo(function ToolRow({ use, result, sessionId }: { use: ToolUse; result?: ToolResult; sessionId: string }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const { server, tool } = toolDisplayName(use.name);
  const summary = summarizeToolInput(use.name, use.input);
  const state = !result ? 'pending' : result.isError ? 'error' : 'ok';
  const resultText = result?.text ?? '';
  const truncated = resultText.length > RESULT_PREVIEW && !full;

  return (
    <div className={`tool tool-${state}${use.parentToolUseId ? ' tool-nested' : ''}${open ? ' open' : ''}`} data-seq={use.seq} data-seq2={result?.seq}>
      <button className="tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="tool-state" />
        <span className="tool-name" title={server ? `${server} · ${tool}` : tool}>
          {toolLabel(use.name)}
        </span>
        <span className="tool-summary">{summary}</span>
        <Icon name="chevron" size={11} />
      </button>
      {result?.images?.length ? <ImageStrip size="small" items={resultImages(sessionId, result)} /> : null}
      {open && (
        <div className="tool-body">
          <ToolInput name={use.name} input={use.input} />
          {result && (
            <div className="tool-result">
              <div className="tool-sub">{result.isError ? 'Error' : 'Result'}</div>
              <pre className="code">{truncated ? resultText.slice(0, RESULT_PREVIEW) + '\n…' : resultText || '(empty)'}</pre>
              {resultText.length > RESULT_PREVIEW && (
                <button className="btn btn-ghost btn-xs" onClick={() => setFull(!full)}>
                  {full ? 'Collapse' : `Show all (${resultText.length.toLocaleString()} characters)`}
                </button>
              )}
            </div>
          )}
          {!result && <div className="tool-sub dim">Waiting for the result…</div>}
        </div>
      )}
    </div>
  );
});

function ToolInput({ name, input }: { name: string; input: unknown }) {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (name === 'Bash' && typeof o.command === 'string') {
    return (
      <>
        {typeof o.description === 'string' && <div className="tool-sub">{o.description}</div>}
        <pre className="code code-cmd">{o.command}</pre>
      </>
    );
  }
  if (name === 'Edit' && typeof o.old_string === 'string' && typeof o.new_string === 'string') {
    return (
      <>
        <div className="tool-sub mono">{String(o.file_path ?? '')}</div>
        <pre className="code diff">
          {o.old_string.split('\n').map((l, i) => (
            <div key={'o' + i} className="diff-del">
              - {l}
            </div>
          ))}
          {o.new_string.split('\n').map((l, i) => (
            <div key={'n' + i} className="diff-add">
              + {l}
            </div>
          ))}
        </pre>
      </>
    );
  }
  return <pre className="code">{prettyJson(input)}</pre>;
}

// ---------------------------------------------------------------- permission requests

/** A permission request: Allow and Deny while it waits, who answered it afterwards (w891). */
export function PermissionCard({
  sessionId,
  requestId,
  toolName,
  input,
  reason,
  pending,
  decision,
  decidedBy,
  who,
  aside,
  links,
}: {
  sessionId: string;
  requestId: string;
  toolName: string;
  input: unknown;
  reason?: string;
  pending: boolean;
  decision?: 'allow' | 'deny';
  decidedBy?: string;
  /** w6825: who asks, on the Waiting on you list ("Honest co-op client (BEAST) wants to use Bash"). */
  who?: string;
  /** w6825: beside the title on the right (how long it has waited). */
  aside?: ReactNode;
  /** w6825: links that sit on the card's own "Show the details" row (the Waiting on you list's "Open the agent"). */
  links?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  // An open "deny and say why" form and its note outlast a reload for a new version (web/src/keep.ts).
  const [denyOpen, setDenyOpen] = useKeptState(`perm.deny.${requestId}`, false);
  const [note, setNote] = useKeptState(`perm.note.${requestId}`, '');
  const [showInput, setShowInput] = useState(false);
  const summary = summarizeToolInput(toolName, input);
  // The answer on its way is not cut off by the reload.
  useEffect(() => {
    holdReload(`perm:${requestId}`, busy);
    return () => holdReload(`perm:${requestId}`, false);
  }, [requestId, busy]);

  const decide = async (allow: boolean, message?: string) => {
    setBusy(true);
    await attempt(api.permission(sessionId, requestId, allow, message));
    setBusy(false);
  };

  const cls = pending ? 'pending' : decision === 'allow' ? 'allowed' : decision === 'deny' ? 'denied' : 'resolved';
  const answeredBy = useContext(ReadOnly);

  if (!pending || answeredBy) {
    return (
      <div className={`perm perm-${cls}`} data-request-id={requestId}>
        <div className="perm-head">
          <Icon name={decision === 'deny' ? 'x' : decision === 'allow' ? 'check' : 'bell'} size={13} />
          <span className="perm-title">{decision === 'allow' ? `Allowed${decidedBy ? ` by ${decidedBy}` : ''}` : decision === 'deny' ? `Denied${decidedBy ? ` by ${decidedBy}` : ''}` : pending && answeredBy ? `Waiting for ${answeredBy}` : 'Permission request'}</span>
          <span className="perm-tool">{toolLabel(toolName)}</span>
          {summary && <span className="perm-summary-inline">{summary}</span>}
        </div>
      </div>
    );
  }

  return (
    <div className={`perm perm-${cls}`} data-request-id={requestId}>
      <div className="perm-head">
        <Icon name="bell" size={14} />
        <span className="perm-title">{who ? `${who} wants to use ${toolLabel(toolName)}` : `Wants to use ${toolLabel(toolName)}`}</span>
        {aside}
      </div>
      {summary && <div className="perm-summary">{summary}</div>}
      {reason && <div className="perm-reason">{reason}</div>}
      {links ? (
        <div className="perm-links">
          <button className="link-btn" onClick={() => setShowInput(!showInput)}>
            {showInput ? 'Hide the details' : 'Show the details'}
          </button>
          {links}
        </div>
      ) : (
        <button className="link-btn" onClick={() => setShowInput(!showInput)}>
          {showInput ? 'Hide the details' : 'Show the details'}
        </button>
      )}
      {showInput && <ToolInput name={toolName} input={input} />}
      {!denyOpen && (
        <div className="perm-actions">
          <button className="btn btn-primary" disabled={busy} onClick={() => decide(true)}>
            <Icon name="check" size={14} /> Allow
          </button>
          <button className="btn btn-outline" disabled={busy} onClick={() => decide(false)}>
            <Icon name="x" size={14} /> Deny
          </button>
          <button className="link-btn" disabled={busy} onClick={() => setDenyOpen(true)}>
            Deny and say why…
          </button>
        </div>
      )}
      {denyOpen && (
        <form
          className="perm-deny"
          data-kept
          onSubmit={(e) => {
            e.preventDefault();
            void decide(false, note.trim() || undefined);
          }}
        >
          <input autoFocus {...FREE_TEXT} className="input" placeholder="Tell the agent what to do instead" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn btn-danger" disabled={busy} type="submit">
            Deny
          </button>
          <button className="btn btn-ghost" type="button" onClick={() => setDenyOpen(false)}>
            Cancel
          </button>
        </form>
      )}
    </div>
  );
}
