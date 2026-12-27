/**
 * What a request's words say about the computers it may run on: "Do NOT run on BEAST or LothLaptop" (w9287), and a later
 * note that takes it back (w11722). Free text only: a computer's settings (noLoadTests, holds) are read elsewhere, first,
 * and no words here lift them.
 *
 * A computer counts as ruled out when a negation comes at most 40 characters before its name in one sentence, unless the
 * words between them show the negation is about something else (governs). w11354 (2026-12-27) waited over 12 h for the
 * computer it was pinned to on "Not stalled: it waits for a quiet turn on LothDesktop". A lost exclusion is worse than a
 * kept false one, so any words governs() does not know keep the computer out.
 */
import type { WorkItem } from '../shared/types.ts';
import { placeId } from './placement.ts';

const NOT_A_NAME = String.raw`(?!(?:not|never|no|avoid|except|without|off|on|to|in|at|or|and|nor)\b)[\w-]+`;
const RUNNER_SETUP = new RegExp(
  String.raw`\b(?:no|without|(?:not|never|don['’]t)\s+(?:to\s+)?(?:add|install|register|create|make|set\s+up|change|start))` +
    String.raw`(?:\s+${NOT_A_NAME}){0,3}?\s+(?:runners?(?:\s+(?:count|slots?|services?|changes?|settings?|restarts?))?|(?:config(?:uration)?|settings?)(?:\s+changes?)?|reboots?|restarts?)` +
    String.raw`(?:\s+(?:is\s+|are\s+)?(?:needed|required|wanted))?` +
    String.raw`\s+(?:on|to|of|for|at|in)\s+(?:the\s+)?${NOT_A_NAME}(?:(?:\s*[,/]\s*(?:(?:or|and|nor)\s+)?|\s+(?:or|and|nor)\s+)(?:(?:on|to|of|for|at|in)\s+)?${NOT_A_NAME})*`,
  'gi',
);

/**
 * `text` without its phrases about how a computer is set up ("no extra runner on biscuit", "do not install a runner on
 * m3"): they say what not to change there, not that the work stays off it. w10842's link leg, pinned to biscuit, was read
 * as barred from it by that phrase and waited 4 h (w10922). Each becomes ";", which ends the reach of a "not" before it.
 */
function withoutSetupPhrases(text: string): string {
  return text.replace(RUNNER_SETUP, ';');
}

const REACH = 40;
const COMPUTER = String.raw`(?:computer|machine|box|host)`;
const ANY_COMPUTER = String.raw`(?:(?:any|every)\s+(?:other\s+)?${COMPUTER}|all\s+(?:other\s+)?${COMPUTER}s|(?:any|every)where(?:\s+else)?|elsewhere)`;
const BUT = String.raw`(?:except|but|besides|other\s+than|apart\s+from)(?:\s+(?:for|on|the))*`;
/** The words that can rule a computer out; group 1 is "anywhere but" and its like, which must stand right before the name. */
const NEGATION = new RegExp(String.raw`\b(?:not|never|no|avoid|except|without|off)\b|\b(${ANY_COMPUTER}\s+(?:but|other\s+than|besides|apart\s+from))\b`, 'gi');
const SEP = String.raw`(?:[,:(—–]|\s-\s)`;

/**
 * What may follow the name for a sentence to be read as about something else: nothing, or a harmless ending ("yet", "after
 * w12"). Anything more could be the ban itself ("not run on BEAST as Ben asked"), and no list of such words is complete.
 */
const ENDS_THERE = /^["'”’*_`)]*(?:\s+(?:yet|so\s+far|now|today|already|again|at\s+all|before))?(?:\s*,?\s*(?:after|behind)\s+w\d+(?:\s*(?:,|and|,\s*and)\s*w\d+)*)?\s*!?\s*$/i;
/** A sentence that asks for something or sets a condition is no report: "make sure it was not run on BEAST". */
const ASKS = /\b(?:if|when|while|unless|until|once|as\s+long\s+as|sure|ensure|check|verify|only|use|pick|choose|accept|require[sd]?|needs?|wants?|that|which|whose|who|counts?|because|so)\b/i;
/** Words that allow or forbid: a sentence with one is no plain report. */
const PERMIT = /\b(?:to|allowed|permitted|permission|approv\w*|may|must|should|shall|can|could|will|would|be|business|leave|wanted|meant|intended|supposed|that|which|who|if|when)\b/i;
/** Where a clause of its own begins: the start of the sentence, or after a break. */
const CLAUSE = String.raw`(?:^|${SEP})\s*(?:[-*>]\s+)?(?:(?:but|and)\s+)?`;
const CLAUSE_START = new RegExp(`${CLAUSE}$`, 'i');
const DONE_THERE = '(?:measured|timed|run|ran|started|tested|reproduced|seen|built|checked|tried|shown|installed|updated)';
/** "It was", "The fix has", "w12 was" before "not measured on", "never run on". */
const IT_WAS = new RegExp(String.raw`${CLAUSE}(?:it|they|w\d+|the\s+[\w-]+)\s+(?:was|were|has|have|had|did)\s+$`, 'i');
const NOT_DONE = new RegExp(String.raw`^\s+(?:yet\s+|been\s+)?${DONE_THERE}\s+(?:yet\s+)?(?:on|at)\s+(?:the\s+)?$`, 'i');
/** "no save has a median of about 30 ms on", "no worker was started on". */
const NONE_DID = new RegExp(String.raw`^\s+(?:[\w-]+\s+){1,3}?(?:(?:has|have|had|shows?|showed)\s[^,:()]*\d[^,:()]*|(?:was|were|has\s+been|had\s+been)\s+${DONE_THERE})\s+(?:on|at)\s+(?:the\s+)?$`, 'i');

/** "Not stalled: it waits for a quiet turn on": the negation says how the work stands, and a new clause where it goes. */
const STANDS_AND_GOES = new RegExp(
  String.raw`^\s+(?:yet\s+)?(?:stalled|stuck|blocked|ready|done|started|urgent|idle|abandoned|dead|lost|broken|late|finished|forgotten|dropped|cancell?ed|hung|failed|held|paused|over|complete|running|an?\s+(?:stall|problem|fault|bug)|(?:action|change|problem|stall|rush|hurry|news)s?)(?:\s+(?:yet|anymore|needed|required))?` +
    String.raw`(?:\s*${SEP}\s*(?:but\s+|and\s+|as\s+|because\s+|since\s+)?|\s+(?:but|as|because|since)\s+)(?:it|this|(?:the|this)\s+(?:timed\s+)?(?:leg|run|request|work))\s+` +
    String.raw`(?:(?:waits|(?:is|must|will)\s+(?:now\s+|still\s+|just\s+)?(?:wait|waiting|queued|pinned))(?:\s+there)?(?:\s+for\s+(?:an?|its|the)\s+(?:[\w-]+\s+){0,3}?[\w-]+)?|(?:runs|goes|starts|(?:must|will)\s+(?:run|start|go))(?:\s+(?:now|next|first|alone))?)` +
    String.raw`\s+(?:on|for|to)\s+(?:the\s+)?$`,
  'i',
);
const ONLY_THERE = /^\s+(?:only|just|merely)\s+(?:on|at)\s+(?:the\s+)?$/i;

const BARRED = String.raw`(?:excluded?|ruled?\s+out|barred|banned|forbidden|prohibited|avoid(?:ed)?|kept\s+off)`;
/** "not excluded from", "no longer ruled out:", "do not avoid", right before the name. */
const NOT_BARRED = new RegExp(String.raw`^\s+(?:longer\s+)?(?:be\s+)?${BARRED}(?:\s+(?:from|on))?(?:\s+running\s+on)?\s*:?\s+(?:the\s+)?$`, 'i');
/** "never on any computer except", "do not run it anywhere but": what follows is where the work may go. */
const EXCEPTION = new RegExp(
  String.raw`${CLAUSE}(?:(?:it|this|the\s+[\w-]+|you|please)\s+)?(?:(?:do|must|should|may|can|shall)\s+)?(?:not|never)\s+(?:(?:run|use|place|start|put|queue|time|build|test|go|measure)\s+)?(?:(?:it|this|them|the\s+(?:leg|run|work))\s+)?(?:(?:on|to|at|use)\s+)?${ANY_COMPUTER}\s+${BUT}\s+$`,
  'i',
);

const escaped = (id: string) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const anyOf = (ids: readonly string[]) => `(?:${[...ids].sort((a, b) => b.length - a.length).map(escaped).join('|')})`;
const idsOf = (known: readonly string[]) => [...new Set(known.map(placeId))].filter(Boolean);

/** The patterns that need the computers' names, built once per list. */
function namePatterns(names: string) {
  const list = String.raw`${names}\b(?:\s*(?:[,/&]|\b(?:or|and|nor)\b)\s*(?:(?:or|and|nor|on|the)\s+)*${names}\b)*`;
  return {
    name: new RegExp(String.raw`\b${names}\b`, 'gi'),
    list,
    /** "BEAST, LothLaptop or " before a name: it is one more of the same list. */
    listBefore: new RegExp(String.raw`\b(?:${names}\b\s*(?:[,/&]|\b(?:or|and|nor)\b)\s*(?:(?:or|and|nor|on|the)\s+)*)+$`, 'i'),
    listAfter: new RegExp(String.raw`^(?:\s*(?:[,/&]|\b(?:or|and|nor)\b)\s*(?:(?:or|and|nor|on|the)\s+)*${names}\b(?![-'’]))+`, 'i'),
    /** "on BEAST, use ", "elsewhere, only on ": the negation has its own computers, and the name is where to go instead. */
    instead: new RegExp(
      String.raw`^\s*(?:elsewhere|anywhere\s+else|(?:run\s+|start\s+)?(?:it\s+)?(?:on\s+|at\s+|to\s+)?(?:the\s+)?${list})\s*${SEP}\s*(?:but\s+|and\s+|then\s+|instead\s+)?` +
        String.raw`(?:only\s+on|use|prefer|(?:run|start|wait|queue|place|put|keep)(?:\s+it)?(?:\s+only)?\s+(?:on|for))\s+(?:the\s+)?$`,
      'i',
    ),
  };
}
type NamePatterns = ReturnType<typeof namePatterns>;
const patternCache = new Map<string, NamePatterns>();
function patternsFor(ids: readonly string[]): NamePatterns {
  const names = anyOf(ids);
  let p = patternCache.get(names);
  if (!p) {
    if (patternCache.size > 50) patternCache.clear();
    patternCache.set(names, (p = namePatterns(names)));
  }
  return p;
}

/**
 * Whether a negation keeps work off the computer named `between` characters after it. Each exemption is a whole form known
 * to be about something else, ending at the name; any other words keep the computer out. `before` and `after` are the rest
 * of the sentence.
 */
function governs(before: string, negation: string, between: string, after: string, p: NamePatterns): boolean {
  if (!ENDS_THERE.test(after.replace(p.listAfter, '')) || ASKS.test(before)) return true;
  const gap = between.replace(p.listBefore, '');
  if (EXCEPTION.test(before + negation + gap)) return false;
  if (/^avoid$/i.test(negation)) return !(/\b(?:not|never)\s+$/i.test(before) && /^\s+(?:the\s+)?$/.test(gap));
  if (!/^(?:not|never|no)$/i.test(negation)) return true;
  if (NOT_BARRED.test(gap) || p.instead.test(gap)) return false;
  if (CLAUSE_START.test(before) && !/^never$/i.test(negation) && STANDS_AND_GOES.test(gap)) return false;
  if (/^not$/i.test(negation) && ONLY_THERE.test(gap)) return !(CLAUSE_START.test(before) || /\b(?:runs?|is|it)\s+$/i.test(before));
  if (PERMIT.test(gap)) return true;
  if (/^no$/i.test(negation)) return !(CLAUSE_START.test(before) && NONE_DID.test(gap));
  return !(IT_WAS.test(before) && NOT_DONE.test(gap));
}

export interface Exclusion {
  id: string;
  /** The words, from the negation to the name. */
  words: string;
  /** Where the name stands in the text that was read. */
  at: number;
}

const WINDOW = 200;
/** How far along its line a "crash hold" is looked for: a brief can be one long line. */
const LINE_WINDOW = 2_000;
/** The sentence up to `at`, with the line before it when that line leads into it ("Make sure:"); "that …" when it is cut. */
function sentenceBefore(body: string, at: number): string {
  const from = Math.max(0, at - WINDOW);
  const near = body.slice(from, at);
  const own = /[^.;\n]*$/.exec(near)![0];
  if (own.length === near.length && from > 0) return `that ${own}`;
  return /[:?]\s*$/.test(near.slice(0, near.length - own.length)) ? `that ${own}` : own;
}

/** Every mention in `body` that rules a computer out. */
function exclusionsIn(body: string, ids: readonly string[], crashHoldLines = false): Exclusion[] {
  if (!ids.length) return [];
  const p = patternsFor(ids);
  const negations = [...body.matchAll(NEGATION)].map((m) => ({ word: m[0], at: m.index, end: m.index + m[0].length, anywhereBut: !!m[1] }));
  const out: Exclusion[] = [];
  let near = 0;
  for (const n of body.matchAll(p.name)) {
    while (near < negations.length && negations[near]!.end < n.index - REACH) near++;
    const end = n.index + n[0].length;
    const after = /^[^.;\n]*/.exec(body.slice(end, end + WINDOW))![0];
    let by: (typeof negations)[number] | undefined;
    for (let i = near; !by && i < negations.length && negations[i]!.end <= n.index; i++) {
      const g = negations[i]!;
      const between = body.slice(g.end, n.index);
      if (/[.;\n]/.test(between) || (g.anywhereBut && !/^\s*(?:(?:on|the)\s+)*$/i.test(between.replace(p.listBefore, '')))) continue;
      const before = sentenceBefore(body, g.at);
      if (governs(before, g.word, between, after, p)) by = g;
    }
    if (!by) continue;
    if (!crashHoldLines) {
      const line = `${body.slice(Math.max(0, by.at - LINE_WINDOW), by.at).split('\n').at(-1)}${body.slice(by.at, end + LINE_WINDOW).split('\n')[0]}`;
      if (/\bcrash\s+hold\b/i.test(line)) continue;
    }
    out.push({ id: placeId(n[0]), words: body.slice(by.at, end).replace(/\s+/g, ' ').trim().slice(0, 80), at: n.index });
  }
  return out;
}

const bodyOf = (text: string) => withoutSetupPhrases(text.replace(/\n\nFF Factory filed this for worker[\s\S]*/, ''));

/**
 * One text's explicit machine exclusions (w9287: e.g. "Do NOT run on BEAST or LothLaptop"), read alone: textExclusions reads
 * all of a request's. Strips FF Factory's auto-appended timed-leg boilerplate and ignores clauses citing a stale "crash
 * hold" (w6687).
 */
export function excludedMachinesFromText(text: string | undefined, known: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (text?.trim()) for (const e of exclusionsIn(bodyOf(text), idsOf(known))) out[e.id] ??= `brief rules out ${e.id}: "${e.words}"`;
  return out;
}

/** True when `text` names `id` other than as one to keep off ("checks BEAST's firewall rule", not "not on BEAST"). */
export function namesMachine(text: string | undefined, id: string, known: readonly string[]): boolean {
  if (!text) return false;
  const body = withoutSetupPhrases(text);
  const out = new Set(exclusionsIn(body, idsOf([...known, id]), true).map((e) => e.at));
  return [...body.matchAll(new RegExp(String.raw`\b${escaped(placeId(id))}\b`, 'gi'))].some((m) => !out.has(m.index));
}

/**
 * The computers a note allows again (w11722), only when the note says that and nothing more: "It may run on BEAST.", "BEAST
 * is allowed again", "BEAST is no longer ruled out". Another sentence beside it could take it back or set a condition.
 */
export function liftedMachinesFromText(text: string | undefined, known: readonly string[]): string[] {
  const ids = idsOf(known);
  if (!text?.trim() || !ids.length) return [];
  const { list, name } = patternsFor(ids);
  const IT = String.raw`(?:it|this|(?:this|the)\s+(?:timed\s+)?(?:leg|run|request|work))`;
  const LEAD = String.raw`^(?:[-*•]\s*)?(?:(?:yes|ok|okay|correction|update|settled|confirmed|decided)\b(?:\s+(?:with|by)\s+[\w-]+)?\s*[,:]\s*)?`;
  const END = String.raw`(?:\s+(?:now|again|too|after\s+all|as\s+well))*\s*[.!]?$`;
  const forms = [
    String.raw`(?:${IT}\s+)?(?:may|can|must|has\s+to|needs\s+to)\s+(?:now\s+)?(?:be\s+)?(?:run|start|go|timed|measured|placed|queued)\s+on\s+(?:the\s+)?(${list})`,
    String.raw`you\s+(?:may|can)\s+(?:now\s+)?(?:run|start|place|time)\s+(?:it|this)\s+on\s+(?:the\s+)?(${list})`,
    String.raw`(?:it\s+is|it['’]s)\s+(?:ok|okay|fine|allowed)\s+to\s+run\s+(?:it\s+)?on\s+(?:the\s+)?(${list})`,
    String.raw`${IT}\s+is\s+(?:now\s+)?(?:allowed|permitted)\s+on\s+(?:the\s+)?(${list})`,
    String.raw`(${list})\s+(?:is|are)\s+(?:now\s+|again\s+)?(?:allowed|permitted)`,
    String.raw`(${list})\s+(?:is|are)\s+(?:not|no\s+longer)\s+${BARRED}`,
    String.raw`(?:${IT}\s+is\s+)?(?:not|no\s+longer)\s+${BARRED}(?:\s+(?:from|on))?\s*:?\s+(${list})`,
  ].map((f) => new RegExp(LEAD + f + END, 'i'));
  const lifted = new Set<string>();
  for (const s of text.split(/(?<=[.;!?])\s+|\n/).map((x) => x.trim().replace(/;$/, '')).filter(Boolean)) {
    const said = s.length <= WINDOW ? forms.map((f) => f.exec(s)?.[1]).find(Boolean) : undefined;
    if (!said) return [];
    for (const n of said.matchAll(name)) lifted.add(placeId(n[0]));
  }
  return [...lifted];
}

type Worded = Pick<WorkItem, 'id' | 'constraints' | 'notes'> & Partial<Pick<WorkItem, 'brief' | 'createdAt'>>;

export interface TextExclusion {
  /** The request whose words they are. */
  request: string;
  source: 'brief' | 'constraints' | 'note';
  /** Who wrote the note. */
  by?: string;
  words: string;
  /** A person's own words: constraints, or a note not marked as their orchestrator's (`own: false`). */
  person: boolean;
}

const isFactory = (by: string | undefined) => /^FF Factory\b/.test(by ?? '');

/**
 * The computers the words of `w`, and of the request it is for, rule out, read oldest first (w11722): a later exclusion
 * stands, and a later note that allows the computer again lifts it. A note on `parent` speaks of `parent`, so it lifts only
 * what `parent`'s own words ruled out. What a person said is lifted only by a person's very words (`verbatim`): `own` alone says
 * whose turn the note was written in, not whose sentence it is.
 * `briefs: false` reads constraints and notes only; `crashHoldLines` counts a line that cites a crash hold too (the audit's
 * reading of a person's words, w6687).
 */
export function textExclusions(w: Worded, parent: Worded | undefined, known: readonly string[], o: { briefs?: boolean; crashHoldLines?: boolean } = {}): Record<string, TextExclusion> {
  const ids = idsOf(known);
  type Said = { x: Worded; at: string; source: TextExclusion['source']; text?: string; by?: string; person: boolean; verbatim?: string[] };
  const texts: Said[] = [w, parent].flatMap((x): Said[] =>
    x
      ? [
          ...(o.briefs === false ? [] : [{ x, at: x.createdAt ?? '', source: 'brief' as const, text: x.brief, person: false }]),
          { x, at: x.createdAt ?? '', source: 'constraints', text: x.constraints, person: true },
          ...(x.notes ?? []).map((n) => ({ x, at: n.at, source: 'note' as const, text: n.text, by: n.by, person: n.own !== false && !isFactory(n.by), verbatim: n.verbatim })),
        ]
      : [],
  );
  texts.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  let standing: (TextExclusion & { id: string })[] = [];
  for (const t of texts) {
    if (!t.text?.trim()) continue;
    if (t.source === 'note' && !isFactory(t.by)) {
      const lifts = liftedMachinesFromText(t.text, ids);
      const theirs = new Set((t.verbatim ?? []).flatMap((v) => liftedMachinesFromText(v, ids)));
      standing = standing.filter((e) => !(lifts.includes(e.id) && (t.x === w || e.request === t.x.id) && (theirs.has(e.id) || !e.person)));
    }
    for (const e of exclusionsIn(bodyOf(t.text), ids, o.crashHoldLines))
      standing.push({ id: e.id, request: t.x.id, source: t.source, ...(t.by ? { by: t.by } : {}), words: e.words, person: t.person });
  }
  const out: Record<string, TextExclusion> = {};
  for (const { id, ...e } of [...standing.filter((e) => e.person), ...standing.filter((e) => !e.person)]) out[id] ??= e;
  return out;
}

/** A pinned leg its words keep off its computer: why, the computer to settle, and whether a person's own words bar it. */
export interface PinConflict {
  why: string;
  on: string;
  person: boolean;
  noteAt?: string;
}

/** When a note on `w` last seemed to allow one of `ids`: one that lifted nothing is told as a failed correction. */
export function lastNoteAllowing(w: Pick<WorkItem, 'notes'>, ids: readonly string[]): string | undefined {
  const name = new RegExp(String.raw`\b${anyOf(ids)}\b`, 'i');
  return (w.notes ?? []).filter((n) => !isFactory(n.by) && name.test(n.text) && /\b(?:may|can|allow\w*|ok|okay|fine|use|lift\w*)\b/i.test(n.text)).at(-1)?.at;
}

/** An exclusion as a request's log says it: `brief rules out beast: "not on BEAST"`. */
export function exclusionText(id: string, e: TextExclusion): string {
  const what = e.source === 'constraints' ? 'constraints rule' : e.source === 'note' ? `${e.by ? `${e.by}'s ` : ''}note rules` : 'brief rules';
  return `${what} out ${id}: "${e.words}"`;
}
