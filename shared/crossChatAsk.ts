// Cross-chat duplicate ask_person guard and lookup (w9232; builds on w6813 single-chat guard).
// One person can have several orchestrators (their All projects / master chat plus one per project cell).
// Before showing a new ask_person card, compare it against the same person's open cards, recently answered/closed cards
// (30 days), and active timers across all of their OTHER chats.
// Pure module: no server or DOM imports, so `node --test` and replay scripts load it directly.

import { splitMedia, type Ask } from './ask.ts';
import type { OpenAsk, RecentAsk } from './types.ts';
import type { OnYouItem } from './waiting.ts';

/** How far back answered/closed cards in other chats are checked (30 days: measured on real history, card 1588 matched card 142238/142621 from 16.9 days earlier). */
export const RECENT_ASK_WINDOW_MS = 30 * 86_400_000;
/** Default lookup window in days for other_chat_asks. */
export const RECENT_ASK_WINDOW_DAYS = 30;
/** At most this many recently answered/closed asks kept per orchestrator chat. */
export const RECENT_ASKS_KEPT = 120;

/** Text-similarity thresholds tuned on 345 real cards across lothsahn's master & Final Factory chats (0 false refusals, 5/5 real duplicates caught). */
export const CROSS_CHAT_MIN_SHARED = 4;
export const CROSS_CHAT_MIN_OVERLAP = 0.4;
export const CROSS_CHAT_MIN_JACCARD = 0.2;

/** Summary of a timer in another chat, for cross-chat lookup and duplicate guard. */
export interface CrossChatTimer {
  id: string;
  title: string;
  note: string;
  scheduleText: string;
  state: 'active' | 'paused' | 'ended';
  nextFireAt?: string;
}

/** Snapshot of one other orchestrator chat belonging to the same person. */
export interface CrossChatSnapshot {
  /** Human-readable chat label, e.g. "Final Factory", "All projects (master)", or a project cell's name. */
  chat: string;
  sessionId?: string;
  open: readonly OpenAsk[];
  recent: readonly RecentAsk[];
  timers: readonly CrossChatTimer[];
  /** w11643: what else waits on the person there: their requests' cards (a worker's question, an approval), in no chat's `open`. */
  cards?: readonly WorkerCard[];
  /** The project did not answer: what is open there is not known. */
  unread?: true;
}

/** A request's card as the lookup names it. */
export interface WorkerCard {
  request: string;
  title: string;
  text: string;
  since: string;
}

/** The requests' cards in a person's "Waiting on you" list (onYou). */
export const workerCardsOf = (items: readonly OnYouItem[]): WorkerCard[] =>
  items.flatMap((i) => {
    if (i.kind !== 'wait') return [];
    const { w, text } = i.item;
    const asked = w.needsYou && !w.needsYou.answered ? w.needsYou.question : undefined;
    return [{ request: w.id, title: clip(w.title, 120), text: clip(asked || text, 300), since: i.at }];
  });

/** A project cell's answer to POST /internal/person-asks; one that cannot be read says so, never "nothing open". */
export function remoteSnapshot(chat: string, r: { status: number; body: string } | undefined): CrossChatSnapshot {
  const unread: CrossChatSnapshot = { chat, open: [], recent: [], timers: [], unread: true };
  if (r?.status !== 200) return unread;
  try {
    const a = JSON.parse(r.body) as { snapshot?: Partial<CrossChatSnapshot> | null; cards?: unknown } | null;
    if (!a || typeof a !== 'object') return unread;
    const s = a.snapshot;
    if (s && (!Array.isArray(s.open) || !Array.isArray(s.recent) || !Array.isArray(s.timers))) return unread;
    const str = (v: unknown) => typeof v === 'string';
    const cards = (Array.isArray(a.cards) ? (a.cards as WorkerCard[]) : []).filter((c) => c && str(c.request) && str(c.title) && str(c.text) && str(c.since));
    return { open: [], recent: [], timers: [], ...(s ?? {}), chat, cards };
  } catch {
    return unread;
  }
}

export type CrossChatMatch =
  | { kind: 'open'; chat: string; card: OpenAsk; by: 'request' | 'text'; shared: string[]; overlap: number; jaccard: number }
  | { kind: 'recent'; chat: string; card: RecentAsk; by: 'request' | 'text'; shared: string[]; overlap: number; jaccard: number }
  | { kind: 'timer'; chat: string; timer: CrossChatTimer; by: 'request' | 'text'; shared: string[]; overlap: number; jaccard: number };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Stop words + FF Factory boilerplate words that carry no topic signal. */
const STOP = new Set(
  (
    'a an and are as at be but by can do does for from go has have he his how i if in is it its look looks looked merge merged merging ' +
    'me my no not now of ok okay on or our please pr pull request say says should so still stills that the their them then there these ' +
    'they this those to too up us was we what when where whether which while who why will with would yes you your before after change ' +
    'changes changed already answer answers answered question questions ask asked ben lothsahn shot shots screenshot image images clip clips ' +
    'build built game player players make made need needs new old one two three four five also only just like want into about ' +
    'over under same other each every some any all than more less very much way time once again first last next good fine right left ' +
    'file filed follow up ups worker workers check checked run running runs start starts started stop stopped keep keeps kept leave ' +
    'turn turns switch switched fix fixed add added move moved close closed open opened use uses used using show shows shown ' +
    'found find own because until since stall stalled ledger cleanup'
  ).split(' '),
);

function stem(w: string): string {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** Topic-bearing content tokens from a question/about/timer text (media stripped, stemmed, stop words removed). */
export function askContentTokens(text: string): Set<string> {
  const clean = splitMedia(text)
    .text.toLowerCase()
    .replace(/[’']s\b/g, '');
  const out = new Set<string>();
  for (const m of clean.matchAll(/[a-z0-9]+/g)) {
    const w = m[0];
    if (w.length < 2 || STOP.has(w) || /^\d+$/.test(w)) continue;
    out.add(stem(w));
  }
  return out;
}

/** Overlap coefficient and Jaccard similarity between two token sets. */
export function tokenSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): { shared: string[]; overlap: number; jaccard: number } {
  if (!a.size || !b.size) return { shared: [], overlap: 0, jaccard: 0 };
  const shared: string[] = [];
  for (const t of a) if (b.has(t)) shared.push(t);
  if (!shared.length) return { shared: [], overlap: 0, jaccard: 0 };
  shared.sort();
  const minSize = Math.min(a.size, b.size);
  const unionSize = a.size + b.size - shared.length;
  return {
    shared,
    overlap: shared.length / minSize,
    jaccard: shared.length / unionSize,
  };
}

/** Extract the single request id a card is about: explicit `request` field, else a unique `wNNN` in its words. */
export function extractAskRequestId(ask: Pick<Ask, 'question' | 'about' | 'options'>, explicit?: string): string | undefined {
  const named = typeof explicit === 'string' && /^w\d+$/i.test(explicit.trim()) ? explicit.trim().toLowerCase() : undefined;
  if (named) return named;
  const parts = [ask.question, ask.about ?? '', ...ask.options.map((o) => `${o.label} ${o.description}`)];
  const ids = [...new Set(parts.flatMap((t) => [...splitMedia(t).text.matchAll(/\bw\d+\b/gi)].map((m) => m[0].toLowerCase())))];
  return ids.length === 1 ? ids[0] : undefined;
}

/** Extract all `wNNN` ids mentioned in a text (e.g. a timer's title + note). */
function requestIdsIn(text: string): Set<string> {
  return new Set([...text.matchAll(/\bw\d+\b/gi)].map((m) => m[0].toLowerCase()));
}

const askText = (ask: Pick<Ask, 'question' | 'about'>) => `${ask.question} ${ask.about ?? ''}`.trim();

function normQuestion(s: string): string {
  return splitMedia(s)
    .text.toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function sameQuestionWords(a: string, b: string): boolean {
  const [x, y] = [normQuestion(a), normQuestion(b)];
  if (!x || !y) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short === long || (short.length >= 24 && long.includes(short));
}

function isTextMatch(sim: { shared: string[]; overlap: number; jaccard: number }): boolean {
  return sim.shared.length >= CROSS_CHAT_MIN_SHARED && sim.overlap >= CROSS_CHAT_MIN_OVERLAP && sim.jaccard >= CROSS_CHAT_MIN_JACCARD;
}

/**
 * Find the strongest duplicate of `candidate` across all of the person's OTHER chats (`others`):
 * open cards, recently answered/closed cards within `windowMs`, and active timers.
 * Priority: open card > recent card > active timer; within each tier: request match > higher Jaccard > higher overlap > newer.
 */
export function findCrossChatDuplicate(
  candidate: { ask: Ask; request?: string },
  others: readonly CrossChatSnapshot[],
  nowMs: number,
  windowMs = RECENT_ASK_WINDOW_MS,
): CrossChatMatch | undefined {
  const candReq = extractAskRequestId(candidate.ask, candidate.request);
  const candTokens = askContentTokens(askText(candidate.ask));

  let best: { rank: [number, number, number, number, number]; match: CrossChatMatch } | undefined;
  const consider = (tier: number, byReq: boolean, sim: { shared: string[]; overlap: number; jaccard: number }, tsMs: number, match: CrossChatMatch) => {
    const rank: [number, number, number, number, number] = [tier, byReq ? 1 : 0, sim.jaccard, sim.overlap, tsMs];
    if (!best) {
      best = { rank, match };
      return;
    }
    for (let i = 0; i < rank.length; i++) {
      if (rank[i] !== best.rank[i]) {
        if (rank[i] > best.rank[i]) best = { rank, match };
        return;
      }
    }
  };

  for (const snap of others) {
    // 1. Open cards in other chats (tier 3)
    for (const card of snap.open) {
      const otherReq = extractAskRequestId(card.ask, card.request);
      const reqMatch = Boolean(candReq && otherReq && candReq === otherReq);
      const sim = tokenSimilarity(candTokens, askContentTokens(askText(card.ask)));
      const textMatch = sameQuestionWords(candidate.ask.question, card.ask.question) || isTextMatch(sim);
      if (reqMatch || textMatch) {
        consider(3, reqMatch, sim, Date.parse(card.at) || 0, {
          kind: 'open',
          chat: snap.chat,
          card,
          by: reqMatch ? 'request' : 'text',
          ...sim,
        });
      }
    }

    // 2. Recently answered/closed cards in other chats (tier 2)
    for (const card of snap.recent) {
      const cardMs = Date.parse(card.closedAt || card.at) || 0;
      if (cardMs > 0 && nowMs - cardMs > windowMs) continue;
      const otherReq = extractAskRequestId(card.ask, card.request);
      const reqMatch = Boolean(candReq && otherReq && candReq === otherReq);
      const sim = tokenSimilarity(candTokens, askContentTokens(askText(card.ask)));
      const textMatch = sameQuestionWords(candidate.ask.question, card.ask.question) || isTextMatch(sim);
      if (reqMatch || textMatch) {
        consider(2, reqMatch, sim, cardMs, {
          kind: 'recent',
          chat: snap.chat,
          card,
          by: reqMatch ? 'request' : 'text',
          ...sim,
        });
      }
    }

    // 3. Active standing timers in other chats (tier 1)
    for (const timer of snap.timers) {
      if (timer.state !== 'active') continue;
      const timerText = `${timer.title} ${timer.note}`.trim();
      const reqMatch = Boolean(candReq && requestIdsIn(timerText).has(candReq));
      const sim = tokenSimilarity(candTokens, askContentTokens(timerText));
      const textMatch = isTextMatch(sim);
      if (reqMatch || textMatch) {
        consider(1, reqMatch, sim, 0, {
          kind: 'timer',
          chat: snap.chat,
          timer,
          by: reqMatch ? 'request' : 'text',
          ...sim,
        });
      }
    }
  }

  return best?.match;
}

/** Human-readable refusal message returned to an orchestrator when ask_person duplicates another chat's card or timer (w9232). */
export function formatCrossChatRefusal(personName: string, match: CrossChatMatch): string {
  const why =
    match.by === 'request'
      ? `same request`
      : match.shared.length
        ? `matching topic (${match.shared.slice(0, 6).join(', ')})`
        : `same question`;

  if (match.kind === 'open') {
    const q = clip(splitMedia(match.card.ask.question).text.replace(/\s+/g, ' '), 160);
    const when = match.card.at ? match.card.at.slice(0, 16).replace('T', ' ') + ' UTC' : 'earlier';
    return (
      `Not asked: ${personName} already has an open card in their "${match.chat}" chat (#${match.card.seq}, asked ${when}, ${why}): "${q}". ` +
      `Asking the same question in two chats creates duplicate cards (w9232). Point ${personName} to that open card or wait for their answer there instead. ` +
      `If this really is a different question, call ask_person again with it and it goes through.`
    );
  }

  if (match.kind === 'recent') {
    const q = clip(splitMedia(match.card.ask.question).text.replace(/\s+/g, ' '), 160);
    const when = (match.card.closedAt || match.card.at || '').slice(0, 16).replace('T', ' ') + ' UTC';
    const ans = match.card.answer ? ` Answer/note: "${clip(match.card.answer.replace(/\s+/g, ' '), 240)}".` : '';
    return (
      `Not asked: ${personName}'s "${match.chat}" chat already ${match.card.outcome} a matching card (#${match.card.seq}, ${when}, ${why}): "${q}".${ans} ` +
      `Relay that existing decision instead of re-asking (w9232). ` +
      `If this really is a new question that decision leaves open, call ask_person again with it and it goes through.`
    );
  }

  const note = match.timer.note ? ` Note: "${clip(match.timer.note.replace(/\s+/g, ' '), 200)}".` : '';
  return (
    `Not asked: ${personName}'s "${match.chat}" chat already has an active standing timer covering this (${match.timer.id} "${clip(match.timer.title, 120)}", ${match.timer.scheduleText}, ${why}).${note} ` +
    `Rely on that timer and relay its status instead of asking ${personName} again (w9232). ` +
    `If this really needs a new decision from ${personName}, call ask_person again with it and it goes through.`
  );
}

/** Format the read-only cross-chat lookup (`other_chat_asks`) for an orchestrator. */
export function formatOtherChatsLookup(
  personName: string,
  snapshots: readonly CrossChatSnapshot[],
  nowMs: number,
  opts: { days?: number; query?: string } = {},
): string {
  const days = Math.max(1, Math.min(90, Math.round(opts.days ?? RECENT_ASK_WINDOW_DAYS)));
  const windowMs = days * 86_400_000;
  const q = opts.query?.trim().toLowerCase() ?? '';
  const qTokens = q ? askContentTokens(q) : undefined;
  const matchesFilter = (text: string): boolean => {
    if (!q) return true;
    const low = text.toLowerCase();
    if (low.includes(q)) return true;
    if (qTokens && qTokens.size > 0) {
      const t = askContentTokens(text);
      for (const tok of qTokens) if (t.has(tok)) return true;
    }
    return false;
  };

  if (!snapshots.length) {
    return `${personName} has no other orchestrator chats right now.`;
  }

  const sections: string[] = [];
  for (const snap of snapshots) {
    if (snap.unread) {
      sections.push(`## ${snap.chat}\n(could not be read just now: what is open there is not known)`);
      continue;
    }
    const lines: string[] = [];
    const cards = (snap.cards ?? []).filter((c) => matchesFilter(`${c.request} ${c.title} ${c.text}`));
    const open = snap.open.filter((c) => matchesFilter(`${c.request ?? ''} ${c.ask.question} ${c.ask.about ?? ''}`));
    const recent = snap.recent.filter((c) => {
      const ms = Date.parse(c.closedAt || c.at) || 0;
      if (ms > 0 && nowMs - ms > windowMs) return false;
      return matchesFilter(`${c.request ?? ''} ${c.ask.question} ${c.ask.about ?? ''} ${c.answer ?? ''}`);
    });
    const timers = snap.timers.filter((t) => t.state === 'active' && matchesFilter(`${t.id} ${t.title} ${t.note}`));

    if (open.length) {
      lines.push(`Open cards (${open.length}):`);
      for (const c of open) {
        const req = c.request ? ` [${c.request}]` : '';
        lines.push(`  - #${c.seq}${req} (${c.at.slice(0, 16).replace('T', ' ')} UTC): ${clip(splitMedia(c.ask.question).text.replace(/\s+/g, ' '), 160)}`);
      }
    }
    if (cards.length) {
      lines.push(`Requests waiting on them (${cards.length}):`);
      for (const c of cards) lines.push(`  - [${c.request}] ${c.title} (since ${c.since.slice(0, 16).replace('T', ' ')} UTC): ${clip(splitMedia(c.text).text.replace(/\s+/g, ' '), 160)}`);
    }
    if (recent.length) {
      lines.push(`Recently answered/closed cards (last ${days}d, ${recent.length}):`);
      for (const c of recent.slice(-20).reverse()) {
        const req = c.request ? ` [${c.request}]` : '';
        const when = (c.closedAt || c.at).slice(0, 16).replace('T', ' ');
        const ans = c.answer ? ` -> ${c.outcome}: "${clip(c.answer.replace(/\s+/g, ' '), 140)}"` : ` -> ${c.outcome}`;
        lines.push(`  - #${c.seq}${req} (${when} UTC): ${clip(splitMedia(c.ask.question).text.replace(/\s+/g, ' '), 140)}${ans}`);
      }
    }
    if (timers.length) {
      lines.push(`Active timers (${timers.length}):`);
      for (const t of timers) {
        const next = t.nextFireAt ? `, next ${t.nextFireAt.slice(0, 16).replace('T', ' ')} UTC` : '';
        lines.push(`  - ${t.id} "${clip(t.title, 100)}" (${t.scheduleText}${next}): ${clip(t.note.replace(/\s+/g, ' '), 140)}`);
      }
    }
    if (!lines.length) {
      sections.push(`## ${snap.chat}\n(none${q ? ` matching "${opts.query}"` : ''})`);
    } else {
      sections.push(`## ${snap.chat}\n${lines.join('\n')}`);
    }
  }
  return `Other chats of ${personName} (read-only, last ${days} days${q ? `, filter "${opts.query}"` : ''}):\n\n${sections.join('\n\n')}`;
}
