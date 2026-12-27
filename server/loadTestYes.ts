/**
 * w11163: an owner's own yes that lets ONE request past ONE computer's noLoadTests setting (docs/machines.md "An owner's
 * yes for one load test"). This file decides whether words quoted by an orchestrator are such a yes; it never records one
 * (Orchestrators.setLoadTestYes) and never places anything (shared/capacity.ts barredWorkOf reads the record).
 *
 * What an agent wrote is never taken for the owner's words: a card's question and title, a quoted message in a reply and
 * FF Factory's own notes only say what the owner was answering. The owner's whole message must be a yes and nothing more
 * (one of the few sentence shapes below: word lists let "Ok, let it go" and "can w1 run it" through), and a yes that does not itself say what it lets run counts only when the question asked
 * exactly that. A doubt is a refusal that says what would pass.
 *
 * w11267: the same yes, in the same few shapes, lets one request's heavy work past one computer's noNewHeavyWork (`kind`).
 */
import { questionOf } from '../shared/ask.ts';
import { beforeNote } from '../shared/conditional.ts';
import { REPLY_MARK, SENT_MARK, splitReply, VOICE_LINE } from '../shared/replies.ts';

/** How long after they wrote it an owner's yes can still be recorded. */
export const YES_HOURS = 72;
/** A quote shorter than the owner's whole answer needs at least this many words of it. */
const QUOTE_MIN_WORDS = 4;

export interface OwnerMessage {
  /** When they sent it (ISO). */
  at: string;
  text: string;
}

export interface ReadMessage {
  /** The owner's own words. */
  own: string;
  /** What they were answering (a card's question, the message a reply quotes); an agent may have written it. */
  asked: string;
  /** The request a card's answer names. */
  card?: string;
}

const CARD_HEAD = /^Answer on (w\d+) \(/;
const CARD_TAIL = /\n\n(?:Please put this on w\d+ as my answer|This is [^\n]*'s question; I answer it for )/g;
/** Any label of a message that came from outside the page, however long (VIA_LINE reads labels of up to 120 characters). */
const VIA = /^\[via [^\n]*\]\n/;
const NUMBERED = /^1\. [^\n]*\n {3}/;

/** A person's message split into their own words and what they answered; undefined when the two cannot be told apart. */
export function readOwnerMessage(raw: string): ReadMessage | undefined {
  // An agent of theirs outside the page may have written the first, and the second was said to another person.
  if (VIA.test(raw) || raw.includes(SENT_MARK)) return undefined;
  const text = beforeNote(raw.startsWith(VOICE_LINE) ? raw.slice(VOICE_LINE.length) : raw);
  const head = CARD_HEAD.exec(text);
  if (head) {
    const tail = [...text.matchAll(CARD_TAIL)].at(-1);
    if (!tail) return undefined;
    const body = text.slice(0, tail.index);
    const open = body.indexOf('It asked: “');
    const shut = body.lastIndexOf('”\n\n');
    if (open < 0 || shut < open) return undefined;
    // A title, question or answer that holds these marks itself leaves it open where the owner's words begin.
    if (body.indexOf('It asked: “') !== body.lastIndexOf('It asked: “') || body.indexOf('”\n\n') !== shut) return undefined;
    const own = body.slice(shut + 3).trim();
    // Several questions answered in one message list each question's text among the answers.
    if (!own || NUMBERED.test(own)) return undefined;
    return { own, asked: body.slice(open + 'It asked: “'.length, shut), card: head[1] };
  }
  if (text.includes(REPLY_MARK)) {
    const r = splitReply(text);
    return r.words.trim() ? { own: r.words.trim(), asked: questionOf(r.quote?.excerpt ?? '') ?? r.quote?.excerpt ?? '' } : undefined;
  }
  return text.trim() ? { own: text.trim(), asked: '' } : undefined;
}

const norm = (s: string) =>
  s
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^["'\s]+|["'\s.,;!]+$/g, '');

/** What a yes may let run: a load test (noLoadTests) or heavy work (noNewHeavyWork). */
export type YesKind = 'load' | 'heavy';
const LOAD_TEST = /\bload[- ]?tests?\b|\bnoLoadTests\b|\b(?:stress|soak|saturation|burn-?in)\b|\bbenchmarks?\b/i;
/** "@id" and "@pc" stand for the request and the computer (`marked`). */
const ID = "(?:@id|(?:this|the) request)";
const LEAD = "(?:yes|yep|yeah|yup|y|ok|okay|sure|fine|approved?|absolutely|of course|sounds good|please do|go ahead|go for it|go)";
/** Longer than any plain yes; it also bounds the matching. */
const YES_CHARS = 200;

/** The sentence shapes for one kind: `noun` is what runs, `verb` how it is said to. */
function shapes(noun: string, verb: string) {
  const TEST = `(?:its |the |this |that |one |a )?(?:one |single )?${noun}(?: run)?`;
  const ITS_TEST = `(?:@id's|its|the @id) (?:one |single )?${noun}`;
  const SUBJECT = `(?:it|this|that|${ID}|${ITS_TEST}|${TEST}|(?:this|one|the)(?: one| single)? (?:check|test|run|job|log check))`;
  /** What may stand beside a yes, and changes nothing about it. */
  const BESIDE = [
    `(?:(?:just|only) )?(?:for )?(?:this|that|the)(?: (?:one|single))?(?: (?:${noun}|test|check|run|request|time|once))?`,
    '(?:just|only) once',
    '(?:run|start|do) (?:it|this|that)',
    'allow(?: (?:it|this|that|@id))?',
    'let it run',
    'you (?:may|can)',
    "(?:that's|it's|that is|it is) (?:fine|ok|okay)",
    'no problem|please|thanks|thank you|now|here|there',
    '(?:on|for) (?:@pc|@id)',
  ].join('|');
  /** A yes that says itself what it lets run where. */
  const GRANT = [
    `${ID} (?:can|may) (?:${verb}) ${TEST} on @pc`,
    `(?:let|allow|permit) ${ID} (?:to )?(?:${verb}) ${TEST} on @pc`,
    `${ITS_TEST} (?:can|may) (?:run|start) on @pc`,
    `(?:let|allow|permit) ${ITS_TEST} (?:to )?(?:run|start) on @pc`,
    `(?:i )?(?:allow|approve|permit) ${ITS_TEST} on @pc`,
    `(?:${verb}) ${ITS_TEST} on @pc`,
  ].join('|');
  const SEP = '[\\s,.!;:-]+(?:and )?';
  const END = '[\\s.!]*$';
  return {
    bare: new RegExp(`^(?:${LEAD}|run it|start it|do it|allow(?: (?:it|this|that|@id))?|let it run|you (?:may|can))(?:${SEP}(?:${LEAD}|${BESIDE}))*${END}`),
    whole: new RegExp(`^(?:${LEAD}${SEP})*(?:${GRANT})(?:${SEP}(?:${LEAD}|${BESIDE}))*${END}`),
    /** The question a bare yes must answer: whether the request, its load test (or heavy work) or the asker may run. */
    asksLeave: new RegExp(`^(?:@id: *)?(?:(?:ok|okay|so|and|then),? )?(?:(?:(?:may|can|could|shall|should) (?:i|we|${SUBJECT})|(?:is it )?ok(?:ay)? (?:for ${ID} )?to|do you (?:allow|approve|permit) ${ID} to) (?:${verb})\\b|(?:allow|approve|permit) ${SUBJECT}(?: to (?:${verb}))? (?:on @pc|here|there)\\b|let ${SUBJECT} (?:${verb}) (?:on @pc|here|there)\\b)`),
  };
}
const KINDS = {
  load: { topic: LOAD_TEST, says: 'a load test', its: 'its load test', the: 'the load test', field: 'load_test_yes', ...shapes('load[- ]?test', 'run|start') },
  heavy: { topic: /\bheavy (?:work|builds?)\b|\bnoNewHeavyWork\b/i, says: 'heavy work', its: 'its heavy work', the: 'the heavy work', field: 'heavy_work_yes', ...shapes('heavy (?:work|builds?)', 'run|start|do') },
} as const;
const kindOf = (a: { kind?: YesKind }) => KINDS[a.kind ?? 'load'];
/** What makes a yes to it something else than leave to run. */
const ASKS_OTHER = /\b(?:or|no|never|off|except|everything|anything|anywhere|leave|leaving|move|cancel|skip(?:ped|ping)?|stop|refused?|forbid|keep|avoid|drop|don'?t|instead|without|another|elsewhere|later|late|after|until|unless|if|ask|tell|report|file|close|delete|remove)\b|(?<!\b(?:does|did) )\bnot\b/;
const NO = /\b(?:no|not|never|nope|don'?t|can'?t|won'?t|shouldn'?t|mustn'?t|refuse|deny|denied|decline|stop|cancel|take back|revoke|withdraw|wait|hold|skip|leave|avoid|scrap|drop|forget|keep|instead|off|never ?mind|changed my mind)\b/i;
/** A message stored a second time, with a new time, after the agent ended before it read it (server/sessions.ts, w4067, w8996). */
const SENT_AGAIN = '\n\n[FF Factory] This message reached you ';

const plain = (s: string) => s.replace(/[‘’ʼ]/g, "'");
const requestIds = (s: string) => [...new Set([...s.matchAll(/\bw\d+\b/gi)].map((m) => m[0].toLowerCase()))];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const machinesIn = (s: string, machines: readonly string[]) => machines.filter((id) => new RegExp(`(?<![\\w-])${escape(id)}(?![\\w-])`, 'i').test(s));

/** The first source that names any, in order: the owner's own words before what they were answering. */
const named = (sources: readonly string[][]) => sources.find((x) => x.length) ?? [];

export interface YesAsk {
  /** Default: a load test. */
  kind?: YesKind;
  request: string;
  machine: string;
  /** Every computer's id, so a yes that names another one is seen. */
  machines: readonly string[];
  quoted: string;
  /** The owner's own messages in their orchestrator's chat, oldest first. */
  messages: readonly OwnerMessage[];
  now: number;
  /** Words written before this time (ms) no longer count: the request's last reopen, or the end of an earlier yes. */
  since?: number;
  /** w11623: when they wrote a message holding these words too long ago to count, for the refusal. */
  olderAt?: (quoted: string) => string | undefined;
}

export type YesFound = { words: string; at: string } | { refused: string };

/** Whether `quoted` is an owner's own plain yes to a load test (or, by `kind`, the heavy work) of `request` on `machine`. */
export function findLoadTestYes(a: YesAsk): YesFound {
  const q = norm(a.quoted);
  if (!q) return { refused: 'words is empty: quote their yes verbatim' };
  const from = Math.max(a.now - YES_HOURS * 3_600_000, a.since ?? 0);
  const recent = a.messages.filter((m) => Date.parse(m.at) > from && !m.text.includes(SENT_AGAIN));
  const read = recent.flatMap((m) => {
    const r = readOwnerMessage(m.text);
    return r ? [{ ...r, at: m.at }] : [];
  });
  const quotes = read.filter((r) => norm(r.own) === q || (q.split(' ').length >= QUOTE_MIN_WORDS && norm(r.own).includes(q)));
  const old = quotes.length ? undefined : a.olderAt?.(a.quoted);
  if (old) return { refused: `"${a.quoted.trim().slice(0, 120)}" is in a message they wrote at ${old.slice(0, 16).replace('T', ' ')} UTC, older than the last ${YES_HOURS} hours: found, but too old to count, so ask them again` };
  if (!quotes.length) return { refused: `"${a.quoted.trim().slice(0, 120)}" is not in the own words of a message they wrote in this chat in the last ${YES_HOURS} hours${a.since ? ' (and since the request was reopened, or its earlier yes ended)' : ''}: a card's question, a quoted message, a note, a report or your summary is not theirs` };
  let why = '';
  for (const r of [...quotes].reverse()) {
    const problem = problemOf(r, a);
    if (problem) {
      why ||= problem;
      continue;
    }
    // A message whose words cannot count for a yes (one sent through an agent) still counts against one.
    const later = recent.filter((m) => Date.parse(m.at) > Date.parse(r.at)).find((m, i) => takesBack(readOwnerMessage(m.text) ?? { own: m.text, asked: '' }, a, i === 0));
    return later ? { refused: `a later message of theirs (${later.at.slice(0, 16).replace('T', ' ')} UTC) speaks against it: ask them again` } : { words: r.own, at: r.at };
  }
  return { refused: why };
}

function problemOf(r: ReadMessage, a: YesAsk): string | undefined {
  const own = plain(r.own);
  const asked = untitled(plain(r.asked));
  const id = a.request.toLowerCase();
  const ids = [...new Set([...requestIds(own), ...(r.card ? [r.card.toLowerCase()] : []), ...requestIds(asked)])];
  if (ids.length !== 1 || ids[0] !== id) return `their message${r.asked ? ', with what it answers,' : ''} names ${ids.length ? ids.join(', ') : 'no request'}, and a yes counts for the one request it names (${a.request})`;
  const at = named([machinesIn(own, a.machines), machinesIn(asked, a.machines)]);
  if (at.length !== 1 || at[0]!.toLowerCase() !== a.machine.toLowerCase()) return `their message names ${at.length ? at.join(', ') : 'no computer'}, and a yes counts for the one computer it names (${a.machine})`;
  const k = kindOf(a);
  if (!k.topic.test(own) && !k.topic.test(asked)) return `neither their words nor the question they answered says it is about ${k.says}`;
  const words = marked(own, a);
  if (words.length <= YES_CHARS && k.whole.test(words)) return undefined;
  if (words.length > YES_CHARS || !k.bare.test(words)) return 'their words are not a plain yes and nothing more (a condition, a question, a no or another subject beside it is not one)';
  return asksLeave(asked, a) ? undefined : `the question they answered does not plainly ask to let ${k.the} run there, in one question`;
}

/** A text with the request's id and the computer's as "@id" and "@pc", in lower case. */
const marked = (s: string, a: YesAsk) =>
  [[a.request, '@id'], [a.machine, '@pc']]
    .reduce((t, [name, mark]) => t.replace(new RegExp(`(?<![\\w-])${escape(name!)}(?![\\w-])`, 'gi'), mark!), s)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Without the plain-English title in brackets after a request's id, which may name anything. */
function untitled(s: string): string {
  let out = s.replace(/[*_`]/g, '');
  for (let was = ''; was !== out; ) {
    was = out;
    out = out.replace(/\b(w\d+) \([^()]*\)/gi, '$1').replace(/(\bw\d+ \([^()]*)\(([^()]*)\)/gi, '$1$2');
  }
  return out;
}

/**
 * w11335: when an owner answers a noLoadTests [needs you] question about one request and one computer (in any of their
 * chats or tabs), find their own plain yes for that exact request and computer.
 */
export function findNeedsYouLoadTestYes(a: Omit<YesAsk, 'machine' | 'quoted'> & { noLoadTestsMachines: readonly string[]; askedText: string }): { machine: string; words: string; at: string } | undefined {
  if (!KINDS.load.topic.test(a.askedText)) return undefined;
  const from = Math.max(a.now - YES_HOURS * 3_600_000, a.since ?? 0);
  const recent = a.messages.filter((m) => Date.parse(m.at) > from && !m.text.includes(SENT_AGAIN));
  for (const m of [...recent].reverse()) {
    const r = readOwnerMessage(m.text);
    if (!r) continue;
    const own = plain(r.own);
    const asked = untitled(plain(r.asked));
    const ids = [...new Set([...requestIds(own), ...(r.card ? [r.card.toLowerCase()] : []), ...requestIds(asked)])];
    if (ids.length !== 1 || ids[0] !== a.request.toLowerCase()) continue;
    const at = named([machinesIn(own, a.machines), machinesIn(asked, a.machines), machinesIn(a.askedText, a.machines)]);
    if (at.length !== 1) continue;
    const machine = a.noLoadTestsMachines.find((id) => id.toLowerCase() === at[0]!.toLowerCase());
    if (!machine) continue;
    const found = findLoadTestYes({ ...a, kind: 'load', machine, quoted: r.own });
    if ('words' in found) return { machine, ...found };
  }
  return undefined;
}

/** Whether what they answered holds one question, and it asks leave to run the load test on that computer. */
function asksLeave(asked: string, a: YesAsk): boolean {
  if (asked.split('?').length !== 2 || /\n1\. /.test(asked)) return false;
  const [before, after] = asked.split('?') as [string, string];
  if (NO.test(after) || ASKS_OTHER.test(after.toLowerCase())) return false;
  const question = marked(before.split(/[.!;]\s+|\n+/).at(-1)!, a);
  const topic = kindOf(a).topic.test(marked(before, a));
  return topic && [question, question.split(/: +/).at(-1)!].some((q) => kindOf(a).asksLeave.test(q) && !ASKS_OTHER.test(q) && q.includes('@pc'));
}

/** Whether a later message speaks against the yes. The one right after it does so without naming anything ("Actually, don't"). */
function takesBack(x: ReadMessage, a: YesAsk, next: boolean): boolean {
  const own = plain(x.own);
  if (!NO.test(own)) return false;
  const all = `${x.card ?? ''} ${own} ${x.asked}`;
  const ids = requestIds(all);
  return ids.includes(a.request.toLowerCase()) || machinesIn(own, [a.machine]).length > 0 || (machinesIn(all, [a.machine]).length > 0 && kindOf(a).topic.test(all)) || (!ids.length && (next || kindOf(a).topic.test(own)));
}

/** What passes, for a refusal. */
export const yesNeeds = (request: string, machine: string, who: string, kind: YesKind = 'load') =>
  `What passes: ${who}'s own plain yes, to a card or in a message of theirs here, that names ${request}, ${machine} and ${KINDS[kind].the} (ask on a card: "May ${request} (what it is) run ${KINDS[kind].its} on ${machine}?"), then update_work ${KINDS[kind].field} "${machine}" with those words, verbatim, within ${YES_HOURS} hours`;
