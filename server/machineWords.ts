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

/** Words after the name that turn a report, or a "not only", into a ban or the reason for one: with any of them the computer stays out. */
const BAN_AFTER =
  /\b(?:so|since|because|reasons?|design|purpose|not|never|no|nor|or|only|too|also|well|avoid|away|another|elsewhere|instead|must|should|may|stays?|keep|leave|off|out|use|until|limits|bans?|barred|banned|forbidden|crash\w*|fail\w*|dies|badly|breaks?|hangs?|for)\b|n['’]t\b/i;
/** The fewer such words that count after a form that is plain by itself ("Not stalled: it waits on"). */
const PLAIN_BAN_AFTER =
  /\b(?:never|avoid|away|another|elsewhere|instead|off|bans?|barred|banned|forbidden|crash\w*|fail\w*|dies|badly|breaks?|hangs?|(?:must|should|may|do|does|can|will|is|are)\s+not|cannot)\b|n['’]t\b/i;
/** Words that allow or forbid: a sentence with one is no plain report. */
const PERMIT = /\b(?:to|allowed|permitted|permission|approv\w*|may|must|should|shall|can|could|will|would|be|business|leave|welcome|wanted|meant|intended|supposed|safe|that|which|who|if|when)\b/i;
const DONE_THERE = '(?:measured|timed|run|ran|started|tested|reproduced|seen|built|checked|tried|shown|installed|updated)';
/** "was not measured on", "has never been run on". */
const WAS_BEFORE = /\b(?:was|were|has|have|had|did)\s+$/i;
const NOT_DONE = new RegExp(String.raw`^\s+(?:yet\s+|been\s+)?${DONE_THERE}\s+(?:yet\s+)?(?:on|at)\s+(?:the\s+)?$`, 'i');
/** "never did before, and". */
const NEVER_DID = /^\s+(?:did|had|has|was)(?:\s+before)?\s*[,:;]/i;
/** "no save has a median of about 30 ms on", "no worker was started on". */
const NONE_DID = new RegExp(String.raw`^\s+(?:[\w-]+\s+){1,3}?(?:(?:has|have|had|shows?|showed)\s[^,:()]*\d[^,:()]*|(?:was|were|has\s+been|had\s+been)\s+${DONE_THERE})\s+(?:on|at)\s+(?:the\s+)?$`, 'i');

/** "Not stalled: it waits for a quiet turn on": the negation says how the work stands, and a new clause where it goes. */
const STANDS_AND_GOES = new RegExp(
  String.raw`^\s+(?:(?:yet|really|at\s+all)\s+)?(?:stalled|stuck|blocked|ready|done|started|urgent|idle|abandoned|dead|lost|broken|late|finished|forgotten|dropped|cancell?ed|hung|failed|held|paused|over|complete|running|an?\s+(?:stall|problem|fault|bug)|(?:action|change|problem|stall|rush|hurry|news)s?)(?:\s+(?:yet|anymore|any\s+more|needed|required))?` +
    String.raw`(?:\s*${SEP}\s*(?:but\s+|and\s+|as\s+|because\s+|since\s+)?|\s+(?:but|as|because|since)\s+)(?:it|this|(?:the|this)\s+(?:timed\s+)?(?:leg|run|request|work))\s+` +
    String.raw`(?:(?:waits?|(?:is|are)\s+(?:now\s+|still\s+|just\s+)?(?:waiting|queued|pinned))\b(?:(?!\b(?:or|nor)\b)[^,()])*?|(?:runs?|goes|starts?|(?:must|will|should|may)\s+(?:run|start|go|wait))(?:\s+(?:there|only|now|next|again|first|alone))?)` +
    String.raw`\s+(?:on|for|at|to)\s+(?:the\s+)?$`,
  'i',
);
/** An order before the negation ("do not just run it on"): the words after it are the thing forbidden, not a state. */
const ORDER_BEFORE = /\b(?:do|does|must|should|shall|may|can|could|will|would|let|please|rather)\s+$/i;
const ONLY_THERE = /^\s+(?:only|just|merely)\s+(?:on|at)\s+(?:the\s+)?$/i;

const BARRED = String.raw`(?:excluded?|ruled?\s+out|barred|banned|forbidden|prohibited|avoid(?:ed)?|kept\s+off)`;
/** "not excluded from", "no longer ruled out:", "do not avoid", right before the name. */
const NOT_BARRED = new RegExp(String.raw`^\s+(?:longer\s+)?(?:be\s+)?${BARRED}(?:\s+(?:from|on))?(?:\s+running\s+on)?\s*:?\s+(?:the\s+)?$`, 'i');
const JUST_NEGATED = /\b(?:not|never|no\s+longer)\s+(?:be\s+|kept\s+)?$/i;
/** "never on any computer except", "do not run it anywhere but": what follows is where the work may go. */
const EXCEPTION = new RegExp(String.raw`\b(?:not|never)\b((?:(?!${SEP})[^.;\n])*?)\b(?:(?:on|to|at|use|using)\s+)?${ANY_COMPUTER}\s+${BUT}\s+$`, 'i');
/** A "not" about something else than where the work runs: "I do not mind where, any computer except". */
const NOT_ABOUT_PLACE = /\b(?:mind|matter|matters|care|picky|need|needed|urgent|fussy|sure|know|so|but|and|then|exclu\w+)\b/i;
/** The name is said to be out by the words after it, whatever the negation before it was about. */
const OUT_AFTER = new RegExp(String.raw`^\s+(?:is|are|stays?|remains?)\s+(?:still\s+)?(?:${BARRED}|out|off)\b`, 'i');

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
 * Whether a negation keeps work off the computer named `between` characters after it. Each exemption is a form known to be
 * about something else; any other words keep the computer out. `before` and `after` stay within the sentence.
 */
function governs(before: string, negation: string, between: string, after: string, p: NamePatterns): boolean {
  if (OUT_AFTER.test(after)) return true;
  const gap = between.replace(p.listBefore, '');
  const exception = EXCEPTION.exec(before + negation + gap);
  if (exception && !NOT_ABOUT_PLACE.test(exception[1]!)) return false;
  if (/^(?:avoid|off)$/i.test(negation)) return !(JUST_NEGATED.test(before) && /^\s+(?:the\s+)?$/i.test(gap));
  if (!/^(?:not|never|no)$/i.test(negation)) return true;
  if (!PLAIN_BAN_AFTER.test(after) && (NEVER_DID.test(gap) || (!ORDER_BEFORE.test(before) && STANDS_AND_GOES.test(gap)))) return false;
  if (BAN_AFTER.test(after)) return true;
  if (NOT_BARRED.test(gap) || p.instead.test(gap)) return false;
  if (ORDER_BEFORE.test(before)) return true;
  if (ONLY_THERE.test(gap)) return false;
  if (PERMIT.test(gap)) return true;
  if (/^no$/i.test(negation)) return !NONE_DID.test(gap);
  return !(WAS_BEFORE.test(before) && NOT_DONE.test(gap));
}

export interface Exclusion {
  id: string;
  /** The words, from the negation to the name. */
  words: string;
  /** Where the name stands in the text that was read. */
  at: number;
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
    const after = /^[^.;\n]*/.exec(body.slice(end, end + 200))![0];
    let by: (typeof negations)[number] | undefined;
    for (let i = near; !by && i < negations.length && negations[i]!.end <= n.index; i++) {
      const g = negations[i]!;
      const between = body.slice(g.end, n.index);
      if (/[.;\n]/.test(between) || (g.anywhereBut && !/^\s*(?:(?:on|the)\s+)*$/i.test(between.replace(p.listBefore, '')))) continue;
      const before = /[^.;\n]*$/.exec(body.slice(Math.max(0, g.at - 80), g.at))![0];
      if (governs(before, g.word, between, after, p)) by = g;
    }
    if (!by) continue;
    if (!crashHoldLines) {
      const eol = body.indexOf('\n', n.index);
      if (/\bcrash\s+hold\b/i.test(body.slice(body.lastIndexOf('\n', by.at) + 1, eol === -1 ? body.length : eol))) continue;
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
 * The computers a note allows again (w11722), only in a sentence that says that and nothing more: "It may run on BEAST.",
 * "BEAST is allowed again", "BEAST is no longer ruled out". A text that also rules the computer out allows nothing.
 */
export function liftedMachinesFromText(text: string | undefined, known: readonly string[]): string[] {
  const ids = idsOf(known);
  if (!text?.trim() || !ids.length) return [];
  const { list, name } = patternsFor(ids);
  const IT = String.raw`(?:it|this|(?:this|the)\s+(?:timed\s+)?(?:leg|run|request|work))`;
  const LEAD = String.raw`^(?:[-*•>]\s*)?(?:(?:yes|ok|okay|correction|update|settled|confirmed|decided)\b(?:\s+(?:with|by)\s+[\w-]+)?\s*[,:]\s*)?`;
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
  for (const s of text.split(/(?<=[.;!?])\s+|\n/).map((x) => x.trim().replace(/;$/, ''))) {
    if (s.length > 200) continue;
    const said = forms.map((f) => f.exec(s)?.[1]).find(Boolean);
    for (const n of said?.matchAll(name) ?? []) lifted.add(placeId(n[0]));
  }
  if (lifted.size) for (const e of exclusionsIn(bodyOf(text), ids, true)) lifted.delete(e.id);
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
 * what `parent`'s own words ruled out; a note in an orchestrator's words (`own: false`) lifts nothing a person said.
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
      const theirs = new Set(t.person ? lifts : (t.verbatim ?? []).flatMap((v) => liftedMachinesFromText(v, ids)));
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

/** When a note on `w` last named one of `ids`: a correction that lifted nothing is told as new. */
export function lastNoteNaming(w: Pick<WorkItem, 'notes'>, ids: readonly string[]): string | undefined {
  const name = new RegExp(String.raw`\b${anyOf(ids)}\b`, 'i');
  return (w.notes ?? []).filter((n) => !isFactory(n.by) && name.test(n.text)).at(-1)?.at;
}

/** An exclusion as a request's log says it: `brief rules out beast: "not on BEAST"`. */
export function exclusionText(id: string, e: TextExclusion): string {
  const what = e.source === 'constraints' ? 'constraints rule' : e.source === 'note' ? `${e.by ? `${e.by}'s ` : ''}note rules` : 'brief rules';
  return `${what} out ${id}: "${e.words}"`;
}
