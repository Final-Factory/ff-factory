// A question the orchestrator asks its person with buttons (w1397; docs/orchestrators.md, "Questions with buttons").
// Ben, 2026-10-16: "when you are asking me questions lets do it like claude code where you give whatever your recommended
// options are (saying which one you most prefer) and then a 'chat more about this' option. make a button for each to accept
// that answer then just use it instead of me having to type".
//
// The orchestrator calls its `ask_person` tool; the call stays in the transcript as a tool_use event, and the page draws
// that event as the question with one button per option (the recommended one first) and a last "Chat more about this".
// A click is sent as the person's own reply to that event (shared/replies.ts: their words are the option's label, then
// FF Factory's mark and the question quoted), so it reads, gates and renders like a reply they typed. The buttons lock by
// reading the transcript: a message of the person's that quotes this event is the answer. No imports from the page or the
// server, so both and `node --test` load it.
import { noteIndex, splitReply } from './replies.ts';
import { MD_IMAGE } from './imagePaths.ts';
import { ALLOWS_LEAD, allowsLine, parseAllows } from './cardGrant.ts';

/** The tool's name; the transcript shows it as `mcp__<server>__ask_person`. */
export const ASK_TOOL = 'ask_person';

/** Whether a tool_use event's name is the question tool. */
export const isAskTool = (name: string) => name === ASK_TOOL || name.endsWith(`__${ASK_TOOL}`);

/** The option that never answers: it opens the person's reply box on the question. Added by the page, never sent. */
export const CHAT_MORE_LABEL = 'Chat more about this';
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const QUESTION_CHARS = 600;
export const LABEL_CHARS = 90;
/** The most a label may be when given (w1869): one over LABEL_CHARS is shortened and its full text moved to its description. */
export const LABEL_INPUT_CHARS = 600;
export const DESCRIPTION_CHARS = 220;
/** The longest `about` line (w7369, shared/cardContext.ts): what the request is and why it asks now. */
export const ABOUT_CHARS = 300;
/**
 * Room for stills and clips on top of the words (w1419): a question or an option may name its media as
 * `![what it shows](<absolute path>)`, which the card shows (AskCard); the limits above count the words only.
 */
export const MEDIA_CHARS = 1200;
/** At most this many stills and clips per question, and per option. */
export const MAX_MEDIA = 4;

export interface AskMedia {
  alt: string;
  url: string;
}

/**
 * A question's or an option's words and its media apart (w1419: Ben saw "![Option A at 1280](</srv/…>)" as text in the
 * card, never the still): each `![alt](url)` leaves the words (the space it took closes up) and is kept whole.
 */
export function splitMedia(s: string): { text: string; media: AskMedia[] } {
  const media: AskMedia[] = [];
  const text = s
    .replace(MD_IMAGE, (_all, a?: string, b?: string) => {
      const alt = /^!\[([^\]\n]*)\]/.exec(_all)?.[1] ?? '';
      media.push({ alt, url: (a ?? b ?? '').trim() });
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { text, media: media.filter((m) => m.url).slice(0, MAX_MEDIA) };
}

/** Media written back as Markdown, one per line, the target always in <…> (a path may hold spaces). */
export const mediaMarkdown = (media: readonly AskMedia[]) => media.map((m) => `![${m.alt}](<${m.url}>)`).join('\n\n');

/** Words clipped to `max`, then the media whole. */
function withMedia(s: string, max: number): string {
  const { text, media } = splitMedia(s);
  const words = text.slice(0, max);
  return media.length ? `${words}${words ? ' ' : ''}${media.map((m) => `![${m.alt}](<${m.url}>)`).join(' ')}` : words;
}

export interface AskOption {
  /** The answer, as the person would say it: it is sent as their words ("Approve w1360 and merge #1799"). */
  label: string;
  /** One line on what choosing it means. */
  description: string;
  /** The orchestrator's pick. At most one; it is shown first, marked "Recommended". */
  recommended?: boolean;
  /**
   * What choosing it lets the orchestrator do, in one of the fixed forms of shared/cardGrant.ts (w11794). The description ends
   * with that in FF Factory's own words (allowsLine), so every place that draws the card shows it.
   */
  allows?: string;
}

export interface Ask {
  question: string;
  /**
   * What the request is and why it asks now, in plain words (w7369): shown right under the question, above the answers.
   * Checked when it is asked (shared/cardContext.ts aboutProblem); a question asked before w7369 has none.
   */
  about?: string;
  /** Recommended first; the rest in the order given. */
  options: AskOption[];
}

const oneLine = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** A label cut at a word boundary to at most LABEL_CHARS, ending with "…" (w1869). */
export function shortenLabel(label: string): string {
  if (label.length <= LABEL_CHARS) return label;
  const room = label.slice(0, LABEL_CHARS - 1);
  const at = label[room.length] === ' ' ? room.length : room.lastIndexOf(' ');
  return `${(at > 0 ? room.slice(0, at) : room).replace(/[\s,;:.\-–—]+$/, '')}…`;
}

/**
 * The tool's input as an Ask, or a reason it is no question. The recommended option moves to the front; two marked
 * recommended is refused (one pick is the point). A label over LABEL_CHARS is shortened, its full text put first in that
 * option's description, and a warning says so (w1869, lothsahn: "Analyze your recent tool failures"): the page checks the
 * same input again to draw it, so both read the same shortened label.
 */
/** How many stills and clips `s` names as `![..](..)`, before splitMedia keeps MAX_MEDIA of them. */
export const mediaCount = (s: string) => [...s.matchAll(MD_IMAGE)].length;

/**
 * Over MAX_MEDIA a card used to drop the rest without a word (w2664): the asker believed the person saw them. Now the
 * call is refused, saying so.
 */
const tooMuchMedia = (where: string, n: number) =>
  `${where}: ${n} stills or clips, and a card shows at most ${MAX_MEDIA} per question and ${MAX_MEDIA} per option (the rest would not show). Keep the ones that decide it; put the others in the option they belong to.`;

/** Compile structured `stills` into Markdown embeds, or return a validation problem (w9238). */
function compileStills(raw: unknown, where: string): { md: string; count: number } | { problem: string } {
  if (raw === undefined) return { md: '', count: 0 };
  if (!Array.isArray(raw)) return { problem: `${where} stills: must be an array of { path, look_at, sides? }` };
  if (raw.length > MAX_MEDIA) return { problem: tooMuchMedia(where, raw.length) };
  const parts: string[] = [];
  for (const [i, item] of raw.entries()) {
    const s = (item ?? {}) as { path?: unknown; look_at?: unknown; sides?: unknown };
    const p = typeof s.path === 'string' ? s.path.trim() : '';
    const lookAt = typeof s.look_at === 'string' ? s.look_at.replace(/\s+/g, ' ').trim() : '';
    const sides = typeof s.sides === 'string' ? s.sides.replace(/\s+/g, ' ').trim() : '';
    if (!p) return { problem: `${where} still ${i + 1}: missing path (use the /srv/fff/review/... path from publish_review)` };
    if (!lookAt) return { problem: `${where} still ${i + 1}: missing look_at (say what to compare or look at in this still)` };
    const caption = (sides ? `${sides} — ${lookAt}` : lookAt).replace(/[\[\]\n]/g, ' ').trim();
    parts.push(`![${caption}](<${p}>)`);
  }
  return { md: parts.join(' '), count: parts.length };
}

/** Assemble an option's description from structured `changes` and `cost` fields when given (w9238). */
function assembleOptionDescription(raw: { description?: unknown; changes?: unknown; cost?: unknown }): string {
  const written = typeof raw?.description === 'string' ? raw.description.trim() : '';
  const changes = typeof raw?.changes === 'string' ? raw.changes.replace(/\s+/g, ' ').trim() : '';
  const cost = typeof raw?.cost === 'string' ? raw.cost.replace(/\s+/g, ' ').trim() : '';
  if (!changes && !cost) return written;
  const trimDot = (s: string) => s.replace(/[.]+$/, '');
  const base = changes || written;
  if (base && cost) return `${trimDot(base)} — ${trimDot(cost)}.`;
  return base || `${trimDot(cost)}.`;
}

export function checkAsk(input: unknown): { ask: Ask; warnings: string[] } | { problem: string } {
  const o = (input ?? {}) as { question?: unknown; options?: unknown; about?: unknown; what_changed?: unknown; stills?: unknown };
  const qStills = compileStills(o.stills, 'question');
  if ('problem' in qStills) return qStills;
  const rawQuestion = typeof o.question === 'string' ? o.question.trim() : '';
  const question = qStills.md ? `${rawQuestion}${rawQuestion ? ' ' : ''}${qStills.md}` : rawQuestion;
  if (!splitMedia(question).text) return { problem: 'question: the question, in a sentence' };
  if (splitMedia(question).text.length > QUESTION_CHARS) return { problem: `question: at most ${QUESTION_CHARS} characters of words (put the detail in your message above it)` };
  if (mediaCount(question) > MAX_MEDIA) return { problem: tooMuchMedia('question', mediaCount(question)) };
  if (!Array.isArray(o.options) || o.options.length < MIN_OPTIONS || o.options.length > MAX_OPTIONS) return { problem: `options: ${MIN_OPTIONS} to ${MAX_OPTIONS} (the page adds "${CHAT_MORE_LABEL}" itself)` };
  const options: AskOption[] = [];
  const warnings: string[] = [];
  for (const [i, raw] of (o.options as { label?: unknown; description?: unknown; changes?: unknown; cost?: unknown; stills?: unknown; recommended?: unknown; allows?: unknown }[]).entries()) {
    const full = oneLine(raw?.label, LABEL_INPUT_CHARS);
    if (!full) return { problem: 'every option needs a label' };
    const label = shortenLabel(full);
    if (label !== full) warnings.push(`label ${i + 1} was ${full.length} chars, shortened to ${label.length}; the full text is in its description`);
    if (label.toLowerCase() === CHAT_MORE_LABEL.toLowerCase()) return { problem: `"${CHAT_MORE_LABEL}" is added by the page; leave it out` };
    if (options.some((x) => x.label.toLowerCase() === label.toLowerCase())) return { problem: `two options are both "${label}"` };
    const optStills = compileStills(raw?.stills, `option ${i + 1} ("${label}")`);
    if ('problem' in optStills) return optStills;
    const assembled = assembleOptionDescription(raw);
    const written = optStills.md ? `${assembled}${assembled ? ' ' : ''}${optStills.md}` : assembled;
    if (mediaCount(written) > MAX_MEDIA) return { problem: tooMuchMedia(`option ${i + 1} ("${label}")`, mediaCount(written)) };
    // The full label rides in front of the words the option had, and the room grows by its length so those are not cut for it.
    const description = label === full ? (written ? withMedia(written, DESCRIPTION_CHARS) : '') : withMedia(`${full}${splitMedia(written).text ? ' - ' : ''}${written}`, DESCRIPTION_CHARS + full.length + 3);
    const allows = typeof raw?.allows === 'string' && raw.allows.trim() ? raw.allows.replace(/\s+/g, ' ').trim() : undefined;
    const says = allows === undefined ? undefined : parseAllows(allows);
    if (says && 'problem' in says) return { problem: `option ${i + 1} ("${label}") ${says.problem}` };
    const lets = allowsLine(allows);
    const shownText = lets ? `${description}${description ? ' ' : ''}${lets}` : description;
    // The person must see FF Factory's line whole: a picture's markup before it or in it would swallow it.
    if (lets && !splitMedia(shownText).text.endsWith(lets)) return { problem: `option ${i + 1} ("${label}"): what it allows would not show whole on the card; take the picture markup ("![") out of its description and its allows` };
    options.push({ label, description: lets ? `${description}${description ? ' ' : ''}${lets}` : description, ...(raw?.recommended === true ? { recommended: true } : {}), ...(allows ? { allows } : {}) });
  }
  const about = oneLine(o.about || o.what_changed, ABOUT_CHARS);
  if (options.some((x) => x.allows)) {
    const written = [question, about, ...options.flatMap((x) => [x.label, x.description.replace(allowsLine(x.allows), '')])].join('\n');
    if (written.toLowerCase().includes(ALLOWS_LEAD.toLowerCase())) return { problem: `only FF Factory writes "${ALLOWS_LEAD} ..." on a card; leave it out, and say what an answer does in allows` };
    if (/[^\P{Cf}\u200D]/u.test(written)) return { problem: 'the card has invisible characters in it; write it again without them' };
  }
  const picks = options.filter((x) => x.recommended);
  if (picks.length > 1) return { problem: 'mark ONE option recommended: the one you most prefer' };
  if (picks.length === 1) options.unshift(...options.splice(options.indexOf(picks[0]), 1));
  return { ask: { question, ...(about ? { about } : {}), options }, warnings };
}

/** The question as the quote of an answer shows it: the question, then its options (recommended marked). */
export function askExcerpt(ask: Ask): string {
  // The words only: a quote has no room for media paths (w1419).
  const words = (s: string) => splitMedia(s).text;
  return [words(ask.question), ...ask.options.map((o, i) => `${i + 1}. ${o.label}${o.recommended ? ' (Recommended)' : ''}${words(o.description) ? ` - ${words(o.description)}` : ''}`)].join('\n');
}

/** The question alone, from the excerpt askExcerpt wrote (a reply's quote shows it without the options); undefined for any other text. */
export function questionOf(excerpt: string): string | undefined {
  const m = /^([^\n]+)\n1\. .+\n2\. /.exec(excerpt);
  return m ? m[1] : undefined;
}

/** Which option a person's message chose, if it answers the question at `askSeq`: its index in `ask.options`, else undefined. */
export function chosenIn(ask: Ask, text: string, held: string | readonly string[] = ''): number | undefined {
  // A note of FF Factory's (NOTE_MARKS: held calls, open questions) rides after a message's words and is not theirs.
  const words = splitReply(text, held).words;
  const end = noteIndex(words, held);
  const own = (end < 0 ? words : words.slice(0, end)).trim();
  const i = ask.options.findIndex((o) => o.label === own);
  return i < 0 ? undefined : i;
}

/**
 * How the question stands, from the person's messages after it (`later`): answered by a click on option `chosen`, or
 * still open. A message of theirs that quotes the question but is not one of its labels (a typed reply to it) leaves it
 * open: only a click settles it.
 */
export function answerOf(ask: Ask, askSeq: number, later: readonly { text: string }[], held: string | readonly string[] = ''): { chosen: number } | undefined {
  for (const m of later) {
    if (splitReply(m.text, held).quote?.seq !== askSeq) continue;
    const chosen = chosenIn(ask, m.text, held);
    if (chosen !== undefined) return { chosen };
  }
  return undefined;
}
